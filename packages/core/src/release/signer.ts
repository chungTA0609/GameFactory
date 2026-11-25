import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  assertNoSymlinkInAncestorsAndTarget,
  ensureSafeDirectoryNoSymlinks,
  inspectPathLstat
} from "../artifacts/fs-guard.js";
import {
  ANDROID_AAB_SIGNATURE_ALGORITHMS,
  buildSanitizedSubprocessEnv,
  collectConfiguredSecretEnvKeys,
  redactSecretsFromText,
  resolveConfiguredSecret,
  type AndroidAabSignatureAlgorithm,
  type RedactedSecret,
  type SubprocessEnvProfile
} from "../config/index.js";
import { ChildProcessCommandRunner } from "../static-checks/index.js";
import {
  ArchiveSecurityError,
  inspectAabArchive,
  inspectApkArchiveStructure,
  sanitizeAabArchiveForResigning
} from "./aab-archive.js";
import {
  isAndroidDebugCertificate,
  isAuthorizedReplaceableSourceDebugSigner,
  loadTrustedPublicCertificate,
  normalizeCertificateSha256,
  parseApksignerVerifyOutput,
  parseJarsignerVerifyOutput,
  parseKeytoolPrintcertJarfileOutput,
  resolveAabSignatureAlgorithmFromPublicKeyType
} from "./cert-verify.js";
import type { ReleaseGateErrorCode } from "./errors.js";
import { evaluateReleaseSigningGate } from "./policy.js";
import type {
  AndroidReleaseSignRequest,
  AndroidReleaseSignResult,
  AndroidSigningKeyRole,
  VerifiedSignerCertificateInfo
} from "./types.js";

async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function normalizeFsPathKey(p: string): string {
  const normalized = resolve(p).replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function discoverBuildToolsBinary(
  env: Readonly<Record<string, string | undefined>>,
  binaryName: string
): string | null {
  const sdkRoot = env["ANDROID_HOME"] ?? env["ANDROID_SDK_ROOT"];
  if (sdkRoot === undefined || sdkRoot.trim().length === 0) {
    return null;
  }
  const buildToolsDir = resolve(sdkRoot.trim(), "build-tools");
  if (!existsSync(buildToolsDir)) {
    return null;
  }
  try {
    const versions = readdirSync(buildToolsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const ver of versions) {
      const candidate = resolve(buildToolsDir, ver, binaryName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function discoverJdkBinary(
  env: Readonly<Record<string, string | undefined>>,
  binaryName: string
): string | null {
  const javaHome = env["JAVA_HOME"];
  if (javaHome === undefined || javaHome.trim().length === 0) {
    return null;
  }
  const candidate = resolve(javaHome.trim(), "bin", binaryName);
  return existsSync(candidate) ? candidate : null;
}

function resolveSiblingKeytoolFromJarsigner(jarsignerExe: string): string | null {
  const trimmed = jarsignerExe.trim();
  if (!trimmed.includes("/") && !trimmed.includes("\\")) {
    return null;
  }
  const keytoolName = process.platform === "win32" ? "keytool.exe" : "keytool";
  const sibling = resolve(dirname(trimmed), keytoolName);
  return existsSync(sibling) ? sibling : null;
}

/**
 * Deterministic JVM locale arguments for JDK CLI tools (`jarsigner`, `keytool`)
 * whose stdout/stderr are parsed as English text (V4R-004).
 * Passed via explicit `-J` argv flags without mutating global `process.env` or `JAVA_TOOL_OPTIONS`.
 */
const JDK_ENGLISH_LOCALE_ARGS = ["-J-Duser.language=en", "-J-Duser.country=US"] as const;

const EXCLUSIVE_COPY_CHUNK_BYTES = 256 * 1024;

interface ResolvedExpectedCertificate {
  readonly keyRole: AndroidSigningKeyRole;
  readonly expectedSha256: string;
  readonly sourceDescription: string;
  readonly loadedCertInfo: VerifiedSignerCertificateInfo | null;
}

function resolveExpectedSigningCertificate(
  request: AndroidReleaseSignRequest,
  allowedDebugFingerprints: ReadonlySet<string>
):
  | { readonly ok: true; readonly value: ResolvedExpectedCertificate }
  | { readonly ok: false; readonly errorCode: ReleaseGateErrorCode; readonly reason: string } {
  const androidSigning = request.factoryConfig.signing.android;
  const keyRole: AndroidSigningKeyRole =
    request.expectedSigningKeyRole ??
    (request.artifactFormat === "aab" ? "google_play_upload_key" : "direct_release_key");

  // Explicitly separate Google Play Upload Key (AAB), Direct Release Key (APK / other channels),
  // and Google Play App Signing Key (managed by Google Play — NEVER substituted for upload signing).
  const rawSha =
    request.expectedCertificateSha256 ??
    (keyRole === "google_play_upload_key"
      ? androidSigning.uploadCertSha256
      : androidSigning.releaseCertSha256);

  const rawCertPath =
    request.expectedCertificatePath ??
    (keyRole === "google_play_upload_key"
      ? androidSigning.uploadCertPath
      : androidSigning.releaseCertPath);

  if (rawSha === undefined && rawCertPath === undefined) {
    const expectedFields =
      keyRole === "google_play_upload_key"
        ? "signing.android.uploadCertSha256 / uploadCertPath (Google Play upload certificate, distinct from playAppSigningCertSha256)"
        : "signing.android.releaseCertSha256 / releaseCertPath";
    return {
      ok: false,
      errorCode: "REL_EXPECTED_CERT_MISSING",
      reason: `Missing independently trusted expected certificate configuration for ${request.artifactFormat.toUpperCase()} (${keyRole}). Configure ${expectedFields} before production signing.`
    };
  }

  let normalizedFromSha: string | null = null;
  if (rawSha !== undefined) {
    normalizedFromSha = normalizeCertificateSha256(rawSha);
    if (normalizedFromSha === null) {
      return {
        ok: false,
        errorCode: "REL_EXPECTED_CERT_INVALID",
        reason: `Configured expected certificate SHA-256 fingerprint for ${keyRole} is malformed or still a placeholder.`
      };
    }
  }

  let loadedCertInfo: VerifiedSignerCertificateInfo | null = null;
  if (rawCertPath !== undefined) {
    try {
      loadedCertInfo = loadTrustedPublicCertificate(rawCertPath);
    } catch (error) {
      return {
        ok: false,
        errorCode: "REL_EXPECTED_CERT_INVALID",
        reason: `Failed to load trusted public signing certificate for ${keyRole}: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  if (
    normalizedFromSha !== null &&
    loadedCertInfo !== null &&
    normalizedFromSha !== loadedCertInfo.sha256Fingerprint
  ) {
    return {
      ok: false,
      errorCode: "REL_EXPECTED_CERT_INVALID",
      reason: `Configured expected certificate SHA-256 (${normalizedFromSha}) disagrees with trusted certificate file (${loadedCertInfo.sha256Fingerprint}) for ${keyRole}.`
    };
  }

  const expectedSha256 = normalizedFromSha ?? loadedCertInfo!.sha256Fingerprint;

  if (allowedDebugFingerprints.has(expectedSha256)) {
    return {
      ok: false,
      errorCode: "REL_EXPECTED_CERT_INVALID",
      reason: `Refusing to use a configured debug certificate fingerprint (${expectedSha256.slice(0, 12)}...) as the authorized production/upload signing certificate.`
    };
  }
  if (loadedCertInfo !== null && isAndroidDebugCertificate(loadedCertInfo, allowedDebugFingerprints)) {
    return {
      ok: false,
      errorCode: "REL_EXPECTED_CERT_INVALID",
      reason: "Configured trusted public certificate appears to be a self-signed Android Debug certificate; refusing production signing."
    };
  }

  const sourceDescription =
    loadedCertInfo !== null && normalizedFromSha !== null
      ? `${keyRole} (SHA-256 + public certificate file cross-checked)`
      : loadedCertInfo !== null
        ? `${keyRole} (public certificate file)`
        : `${keyRole} (configured SHA-256 fingerprint)`;

  return {
    ok: true,
    value: {
      keyRole,
      expectedSha256,
      sourceDescription,
      loadedCertInfo
    }
  };
}

function resolveAabSignatureAlgorithm(
  request: AndroidReleaseSignRequest,
  loadedCertInfo: VerifiedSignerCertificateInfo | null
):
  | { readonly ok: true; readonly algorithm: AndroidAabSignatureAlgorithm }
  | { readonly ok: false; readonly errorCode: ReleaseGateErrorCode; readonly reason: string } {
  const configuredAlg =
    request.aabSignatureAlgorithm ?? request.factoryConfig.signing.android.aabSignatureAlgorithm;

  if (
    configuredAlg !== undefined &&
    !ANDROID_AAB_SIGNATURE_ALGORITHMS.includes(configuredAlg)
  ) {
    return {
      ok: false,
      errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
      reason: `Unsupported configured AAB signature algorithm "${String(configuredAlg)}"; supported values are [${ANDROID_AAB_SIGNATURE_ALGORITHMS.join(", ")}].`
    };
  }

  if (loadedCertInfo !== null) {
    const derived = resolveAabSignatureAlgorithmFromPublicKeyType(loadedCertInfo.publicKeyAlgorithm);
    if (!derived.ok) {
      return {
        ok: false,
        errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
        reason: derived.reason
      };
    }
    if (configuredAlg !== undefined && configuredAlg !== derived.algorithm) {
      return {
        ok: false,
        errorCode: "REL_EXPECTED_CERT_INVALID",
        reason: `Configured AAB signature algorithm "${configuredAlg}" conflicts with trusted certificate public key algorithm "${loadedCertInfo.publicKeyAlgorithm ?? "unknown"}" (requires "${derived.algorithm}").`
      };
    }
    return { ok: true, algorithm: derived.algorithm };
  }

  return {
    ok: true,
    algorithm: configuredAlg ?? "SHA256withRSA"
  };
}

function resolveAllowedDebugFingerprints(request: AndroidReleaseSignRequest):
  | { readonly ok: true; readonly fingerprints: ReadonlySet<string> }
  | { readonly ok: false; readonly reason: string } {
  const combined = [
    ...(request.factoryConfig.signing.android.allowedDebugCertSha256s ?? []),
    ...(request.allowedDebugCertSha256s ?? [])
  ];
  const fingerprints = new Set<string>();
  for (const raw of combined) {
    const norm = normalizeCertificateSha256(raw);
    if (norm === null) {
      return {
        ok: false,
        reason: `Malformed debug certificate SHA-256 entry in signing.android.allowedDebugCertSha256s.`
      };
    }
    fingerprints.add(norm);
  }
  return { ok: true, fingerprints };
}

class ExclusiveCommitError extends Error {
  public readonly kind: "collision" | "symlink" | "cancelled" | "io";

  public constructor(
    kind: "collision" | "symlink" | "cancelled" | "io",
    message: string,
    cause?: unknown
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "ExclusiveCommitError";
    this.kind = kind;
  }
}

function readFsErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Exclusively commits a verified working signed artifact to `destinationPath` (V4R-003).
 *
 * Security invariants:
 * - Rejects live and dangling symlinks/junctions across destination ancestors and leaf via `lstatSync()`.
 * - Uses kernel-atomic `O_CREAT | O_EXCL | O_WRONLY` (plus `O_NOFOLLOW` where supported) so:
 *   - Existing files are NEVER overwritten (fails atomically with `EEXIST`).
 *   - Pre-existing live or dangling symlinks are NEVER followed.
 *   - Concurrent signing attempts to the same destination cannot race/clobber each other.
 *   - Cross-volume destinations work identically without falling back to non-exclusive `copyFileSync`/`renameSync`.
 * - Tracks `createdDestination` so failure/cancellation cleanup ONLY unlinks a partial file
 *   definitively created by this exact invocation — NEVER deleting a pre-existing file.
 */
/**
 * Snapshot of OS-level regular-file identity used to prevent deleting a concurrently
 * swapped/replaced file during signing-output error cleanup (V5R-001).
 */
export interface FileIdentitySnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}

export function captureRegularFileIdentity(filePath: string): FileIdentitySnapshot | null {
  try {
    const stats = lstatSync(filePath, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return null;
    }
    return {
      dev: stats.dev,
      ino: stats.ino,
      birthtimeNs: stats.birthtimeNs
    };
  } catch {
    return null;
  }
}

function fileIdentityMatches(
  current: FileIdentitySnapshot | null,
  expected: FileIdentitySnapshot | null
): boolean {
  if (current === null || expected === null) {
    return false;
  }
  return (
    current.dev === expected.dev &&
    current.ino === expected.ino &&
    current.birthtimeNs === expected.birthtimeNs
  );
}

/**
 * Unlinks a single regular non-symlink file ONLY if its live OS file identity
 * `(dev, ino, birthtimeNs)` still matches the exact file created by this invocation (V5R-001).
 * Refuses to delete symlinks, directories, or files replaced by another process.
 */
export function unlinkRegularFileIfIdentityMatchesSync(
  filePath: string,
  expectedIdentity: FileIdentitySnapshot | null
): boolean {
  if (expectedIdentity === null) {
    return false;
  }
  try {
    const current = captureRegularFileIdentity(filePath);
    if (!fileIdentityMatches(current, expectedIdentity)) {
      return false;
    }
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Async variant of V5R-001 identity-guarded cleanup that also verifies an expected SHA-256
 * digest (when provided) before unlinking a single regular non-symlink file.
 */
export async function unlinkRegularFileIfIdentityMatches(
  filePath: string,
  expectedIdentity: FileIdentitySnapshot | null,
  expectedSha256?: string | null
): Promise<boolean> {
  if (expectedIdentity === null) {
    return false;
  }
  try {
    const beforeHash = captureRegularFileIdentity(filePath);
    if (!fileIdentityMatches(beforeHash, expectedIdentity)) {
      return false;
    }
    if (expectedSha256 !== undefined && expectedSha256 !== null) {
      const actualSha256 = await sha256File(filePath);
      if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
        return false;
      }
      const afterHash = captureRegularFileIdentity(filePath);
      if (!fileIdentityMatches(afterHash, expectedIdentity)) {
        return false;
      }
    }
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function commitWorkingArtifactToDestination(
  workingFile: string,
  destinationPath: string,
  abortSignal?: AbortSignal
): FileIdentitySnapshot | null {
  const isAborted = (): boolean => abortSignal?.aborted === true;
  if (isAborted()) {
    throw new ExclusiveCommitError("cancelled", "Signed artifact commit cancelled before file creation.");
  }

  const resolvedWorking = resolve(workingFile);
  const resolvedDestination = resolve(destinationPath);

  try {
    const workingCheck = inspectPathLstat(resolvedWorking);
    if (workingCheck.status !== "present" || workingCheck.stats.isSymbolicLink() || !workingCheck.stats.isFile()) {
      throw new ExclusiveCommitError(
        "io",
        `Verified working artifact "${resolvedWorking}" is missing or not a regular non-symlink file.`
      );
    }

    assertNoSymlinkInAncestorsAndTarget(resolvedDestination, "Signed output artifact path");
    ensureSafeDirectoryNoSymlinks(dirname(resolvedDestination), "Signed output parent directory");

    const preDest = inspectPathLstat(resolvedDestination);
    if (preDest.status === "present") {
      if (preDest.stats.isSymbolicLink()) {
        throw new ExclusiveCommitError(
          "symlink",
          `Destination "${resolvedDestination}" is an existing or dangling symlink/reparse point; refusing commit.`
        );
      }
      throw new ExclusiveCommitError(
        "collision",
        `Refusing to overwrite existing file at "${resolvedDestination}".`
      );
    }
  } catch (error) {
    if (error instanceof ExclusiveCommitError) {
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    const isSymlink = msg.toLowerCase().includes("symlink") || msg.toLowerCase().includes("reparse");
    throw new ExclusiveCommitError(isSymlink ? "symlink" : "io", msg, error);
  }

  const openFlags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

  let srcFd: number | null = null;
  let dstFd: number | null = null;
  let createdDestination = false;
  let createdIdentity: FileIdentitySnapshot | null = null;

  try {
    dstFd = openSync(resolvedDestination, openFlags, 0o600);
    createdDestination = true;
    try {
      const fdStats = fstatSync(dstFd, { bigint: true });
      createdIdentity = {
        dev: fdStats.dev,
        ino: fdStats.ino,
        birthtimeNs: fdStats.birthtimeNs
      };
    } catch {
      createdIdentity = null;
    }
    srcFd = openSync(resolvedWorking, fsConstants.O_RDONLY);

    const buffer = Buffer.allocUnsafe(EXCLUSIVE_COPY_CHUNK_BYTES);
    while (true) {
      if (isAborted()) {
        throw new ExclusiveCommitError("cancelled", "Signed artifact commit cancelled during exclusive write.");
      }
      const bytesRead = readSync(srcFd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      let offset = 0;
      while (offset < bytesRead) {
        const written = writeSync(dstFd, buffer, offset, bytesRead - offset);
        if (written <= 0) {
          throw new ExclusiveCommitError("io", `Short write while committing signed artifact to "${resolvedDestination}".`);
        }
        offset += written;
      }
    }

    try {
      fsyncSync(dstFd);
    } catch {
      // Some virtual/network filesystems do not support fsync on regular files; post-write SHA-256 still verifies bytes.
    }
    return createdIdentity;
  } catch (error) {
    if (srcFd !== null) {
      try {
        closeSync(srcFd);
      } catch {}
      srcFd = null;
    }
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {}
      dstFd = null;
    }
    if (createdDestination && createdIdentity !== null) {
      unlinkRegularFileIfIdentityMatchesSync(resolvedDestination, createdIdentity);
    }
    if (error instanceof ExclusiveCommitError) {
      throw error;
    }
    const errno = readFsErrnoCode(error);
    if (errno === "EEXIST") {
      throw new ExclusiveCommitError(
        "collision",
        `Refusing to overwrite existing file or symlink at "${resolvedDestination}" (concurrent or pre-existing EEXIST).`,
        error
      );
    }
    if (errno === "ELOOP") {
      throw new ExclusiveCommitError(
        "symlink",
        `Refusing to follow symlink at destination "${resolvedDestination}" (ELOOP).`,
        error
      );
    }
    throw new ExclusiveCommitError(
      "io",
      `Exclusive write failed for "${resolvedDestination}" (${errno ?? "io"}): ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  } finally {
    if (srcFd !== null) {
      try {
        closeSync(srcFd);
      } catch {}
    }
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {}
    }
  }
}

/**
 * Approval-Gated Production Android Release Signer (FCT-P2-03 + V3R-001).
 *
 * Security invariants:
 * - Rejects development builds via authoritative persisted build_configuration metadata.
 * - Verifies actual source artifact SHA-256 and explicit ReleaseApprovalRecord BEFORE resolving secrets.
 * - Requires an independently trusted expected signing certificate (Google Play Upload Key for AAB,
 *   direct release key for APK; strictly distinct from Google Play managed App Signing Key).
 * - Never modifies the registered source artifact in place; operates strictly inside an isolated
 *   temporary working directory and cleans up on every success, failure, or cancellation path.
 * - APK path: validates ZIP/APK structure -> `zipalign` -> `zipalign -c` -> `apksigner sign` ->
 *   `apksigner verify --verbose --print-certs` -> verifies single signer & exact SHA-256 fingerprint.
 * - AAB path: validates ZIP/AAB structure & existing signatures -> rejects corrupt archives,
 *   multiple existing signature sets, and unexpected third-party signers -> removes old debug
 *   signature material (`META-INF/*.SF`, `*.RSA`, `*.DSA`, `*.EC`, `SIG-*`, digest entries in
 *   `MANIFEST.MF`) while preserving legitimate non-signature `META-INF/` metadata -> verifies
 *   sanitized archive -> `jarsigner` -> `jarsigner -verify -strict -verbose -certs` -> verifies
 *   single authorized signer via direct PKCS#7/X.509 certificate inspection (+ `keytool` cross-check)
 *   matching exact expected SHA-256 fingerprint with zero debug/unauthorized signers remaining.
 * - Never passes keystore/key passwords as CLI arguments or mutates global `process.env`; injects
 *   ephemeral child env vars ONLY into the single signing subprocess and redacts all diagnostics.
 * - Never auto-publishes (`published: false`, `publishAuthorizationRequired: true`).
 */
export class AndroidReleaseSigner {
  public async signApprovedAndroidRelease(
    request: AndroidReleaseSignRequest
  ): Promise<AndroidReleaseSignResult> {
    const signingTool = request.artifactFormat === "apk" ? "apksigner" : "jarsigner";
    const runner = request.processRunner ?? new ChildProcessCommandRunner();
    const env = request.env ?? process.env;
    const knownSecrets: (RedactedSecret | string)[] = [];

    const finish = (partial: {
      readonly status: AndroidReleaseSignResult["status"];
      readonly executed: boolean;
      readonly errorCode: AndroidReleaseSignResult["errorCode"];
      readonly summary: string;
      readonly signingKeyRole?: AndroidSigningKeyRole | null;
      readonly sourceArtifactSha256: string | null;
      readonly signedArtifactPath: string | null;
      readonly signedArtifactSha256: string | null;
      readonly signatureVerified: boolean;
      readonly verifiedSignerSha256?: string | null;
      readonly verifiedSignerSubject?: string | null;
      readonly strippedExistingSignatureFiles?: readonly string[];
      readonly apkAlignedBeforeSigning?: boolean | null;
    }): AndroidReleaseSignResult => ({
      status: partial.status,
      executed: partial.executed,
      errorCode: partial.errorCode,
      summary: redactSecretsFromText(partial.summary, knownSecrets),
      signingTool,
      signingKeyRole: partial.signingKeyRole ?? null,
      sourceArtifactId: request.sourceArtifactId,
      sourceArtifactSha256: partial.sourceArtifactSha256,
      signedArtifactPath: partial.signedArtifactPath,
      signedArtifactSha256: partial.signedArtifactSha256,
      signatureVerified: partial.signatureVerified,
      verifiedSignerSha256: partial.verifiedSignerSha256 ?? null,
      verifiedSignerSubject: partial.verifiedSignerSubject ?? null,
      strippedExistingSignatureFiles: partial.strippedExistingSignatureFiles ?? [],
      apkAlignedBeforeSigning: partial.apkAlignedBeforeSigning ?? null,
      releaseApprovalId: request.releaseApproval?.id ?? null,
      releaseChannel: request.releaseChannel,
      published: false,
      publishAuthorizationRequired: true,
      completedAtUtc: new Date().toISOString()
    });

    const checkCancelled = (
      sourceSha256: string | null,
      keyRole: AndroidSigningKeyRole | null,
      executed: boolean,
      strippedFiles: readonly string[] = []
    ): AndroidReleaseSignResult | null => {
      if (request.abortSignal?.aborted === true) {
        return finish({
          status: "BLOCKED",
          executed,
          errorCode: "REL_SIGNING_CANCELLED",
          summary: "Android release signing was cancelled before verified completion.",
          signingKeyRole: keyRole,
          sourceArtifactSha256: sourceSha256,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false,
          strippedExistingSignatureFiles: strippedFiles
        });
      }
      return null;
    };

    const preCancel = checkCancelled(null, null, false);
    if (preCancel !== null) {
      return preCancel;
    }

    const sourcePath = resolve(request.sourceArtifactPath);
    let sourceInspection;
    try {
      assertNoSymlinkInAncestorsAndTarget(sourcePath, "Source artifact path");
      sourceInspection = inspectPathLstat(sourcePath);
    } catch (error) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
        summary: `Source artifact path inspection failed: ${error instanceof Error ? error.message : String(error)}`,
        sourceArtifactSha256: null,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }
    if (sourceInspection.status === "missing") {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_SOURCE_ARTIFACT_MISSING",
        summary: `Source artifact does not exist on disk: "${sourcePath}".`,
        sourceArtifactSha256: null,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }
    if (sourceInspection.stats.isSymbolicLink() || !sourceInspection.stats.isFile()) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
        summary: `Source artifact "${sourcePath}" must be a regular non-symlink file.`,
        sourceArtifactSha256: null,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    const signedPath = resolve(request.outputSignedPath);
    if (normalizeFsPathKey(sourcePath) === normalizeFsPathKey(signedPath)) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_OUTPUT_OVERWRITE_FORBIDDEN",
        summary: "Output signed artifact path must differ from source artifact path (source artifacts are immutable).",
        sourceArtifactSha256: null,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }
    try {
      assertNoSymlinkInAncestorsAndTarget(signedPath, "Output signed artifact path");
      const destInspection = inspectPathLstat(signedPath);
      if (destInspection.status === "present") {
        return finish({
          status: "BLOCKED",
          executed: false,
          errorCode: "REL_OUTPUT_OVERWRITE_FORBIDDEN",
          summary: destInspection.stats.isSymbolicLink()
            ? `Refusing to write through existing or dangling symlink at "${signedPath}".`
            : `Refusing to overwrite existing output file at "${signedPath}".`,
          sourceArtifactSha256: null,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false
        });
      }
    } catch (error) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_OUTPUT_OVERWRITE_FORBIDDEN",
        summary: `Output signed artifact path rejected: ${error instanceof Error ? error.message : String(error)}`,
        sourceArtifactSha256: null,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    const sourceSha256 = await sha256File(sourcePath);

    // 1. Evaluate explicit human release gate (including persisted buildConfiguration check)
    //    BEFORE accessing any signing secret store!
    const gate = evaluateReleaseSigningGate({
      policy: request.policy,
      projectId: request.projectId,
      featureRecordId: request.featureRecordId,
      specRevisionId: request.specRevisionId,
      specRevision: request.specRevision,
      snapshotHash: request.snapshotHash,
      specApproved: request.specApproved,
      humanReviewCompleted: request.humanReviewCompleted,
      artifactId: request.sourceArtifactId,
      artifactFormat: request.artifactFormat,
      artifactBuildConfiguration: request.artifactBuildConfiguration,
      ...(request.linkedBuildConfiguration !== undefined
        ? { linkedBuildConfiguration: request.linkedBuildConfiguration }
        : {}),
      ...(request.sourceSigningStatus !== undefined
        ? { sourceSigningStatus: request.sourceSigningStatus }
        : {}),
      actualArtifactSha256: sourceSha256,
      releaseChannel: request.releaseChannel,
      releaseApproval: request.releaseApproval,
      ...(request.factoryConfig.signing?.approverIdentity !== undefined
        ? { approverIdentityTrust: request.factoryConfig.signing.approverIdentity }
        : {}),
      ...(request.releaseApprovalIdentityAudit !== undefined
        ? { releaseApprovalIdentityAudit: request.releaseApprovalIdentityAudit }
        : {})
    });

    if (!gate.allowed) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: gate.errorCode,
        summary: gate.reason,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    // 2. Resolve independently trusted expected signing certificate BEFORE touching signing credentials.
    const debugFpResult = resolveAllowedDebugFingerprints(request);
    if (!debugFpResult.ok) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_EXPECTED_CERT_INVALID",
        summary: debugFpResult.reason,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }
    const allowedDebugFingerprints = debugFpResult.fingerprints;

    const expectedCertRes = resolveExpectedSigningCertificate(request, allowedDebugFingerprints);
    if (!expectedCertRes.ok) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: expectedCertRes.errorCode,
        summary: expectedCertRes.reason,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }
    const expectedCert = expectedCertRes.value;

    // 2b. For AAB signing, validate/select compatible jarsigner signature algorithm upfront
    //     from the verified trusted certificate (or explicit config) BEFORE touching signing secrets (V4R-004).
    let resolvedAabSigAlg: AndroidAabSignatureAlgorithm = "SHA256withRSA";
    if (request.artifactFormat === "aab") {
      const algRes = resolveAabSignatureAlgorithm(request, expectedCert.loadedCertInfo);
      if (!algRes.ok) {
        return finish({
          status: "BLOCKED",
          executed: false,
          errorCode: algRes.errorCode,
          summary: algRes.reason,
          signingKeyRole: expectedCert.keyRole,
          sourceArtifactSha256: sourceSha256,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false
        });
      }
      resolvedAabSigAlg = algRes.algorithm;
    }

    // 3. Validate source archive security & existing signatures BEFORE resolving signing secrets.
    let preAabInspection: ReturnType<typeof inspectAabArchive> | null = null;
    try {
      if (request.artifactFormat === "apk") {
        inspectApkArchiveStructure(sourcePath);
      } else {
        preAabInspection = inspectAabArchive(sourcePath);
        if (
          preAabInspection.signatureSets.length > 1 ||
          (preAabInspection.signatureSets.length >= 1 && preAabInspection.customSigEntries.length > 0) ||
          preAabInspection.customSigEntries.length > 1
        ) {
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_ARCHIVE_MULTIPLE_SIGNATURES",
            summary: `Source AAB contains multiple existing signature sets (${preAabInspection.allSignatureEntryNames.join(", ")}); refusing ambiguous re-signing fail-closed.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
        if (preAabInspection.customSigEntries.length > 0) {
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_UNEXPECTED_SIGNATURE_FORMAT",
            summary: `Source AAB contains unrecognized custom JAR signature entry (${preAabInspection.customSigEntries.join(", ")}); refusing re-signing fail-closed.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
        if (preAabInspection.signatureSets.length === 1) {
          const existingSet = preAabInspection.signatureSets[0]!;
          if (existingSet.signers.length !== 1) {
            return finish({
              status: "BLOCKED",
              executed: false,
              errorCode: "REL_ARCHIVE_MULTIPLE_SIGNATURES",
              summary: `Source AAB signature block "${existingSet.blockEntryName}" contains ${existingSet.signers.length} SignerInfo entries; expected 1.`,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false
            });
          }
          const existingSigner = existingSet.signers[0]!;
          const replaceCheck = isAuthorizedReplaceableSourceDebugSigner({
            cert: existingSigner,
            allowedDebugFingerprintsSha256: allowedDebugFingerprints,
            sourceSigningStatus: request.sourceSigningStatus
          });
          if (!replaceCheck.replaceable) {
            return finish({
              status: "BLOCKED",
              executed: false,
              errorCode: "REL_UNEXPECTED_EXISTING_SIGNER",
              summary: replaceCheck.reason,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false
            });
          }
        }
      }
    } catch (error) {
      const code: ReleaseGateErrorCode =
        error instanceof ArchiveSecurityError ? error.code : "REL_ARCHIVE_CORRUPT_OR_UNSAFE";
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: code,
        summary: `Source ${request.artifactFormat.toUpperCase()} archive validation failed: ${error instanceof Error ? error.message : String(error)}`,
        signingKeyRole: expectedCert.keyRole,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    // 4. Resolve Android signing secrets strictly via P0-02 SecretStoreRegistry (never embedded/logged).
    const androidSigning = request.factoryConfig.signing.android;
    let keystorePathSecret: RedactedSecret;
    let keystorePassSecret: RedactedSecret;
    let keyAliasSecret: RedactedSecret;
    let keyPassSecret: RedactedSecret;

    try {
      keystorePathSecret = resolveConfiguredSecret(
        androidSigning.keystorePathSecretRef,
        "signing.android.keystorePathSecretRef",
        "release_sign",
        request.secretStores
      );
      keystorePassSecret = resolveConfiguredSecret(
        androidSigning.keystorePasswordSecretRef,
        "signing.android.keystorePasswordSecretRef",
        "release_sign",
        request.secretStores
      );
      keyAliasSecret = resolveConfiguredSecret(
        androidSigning.keyAliasSecretRef,
        "signing.android.keyAliasSecretRef",
        "release_sign",
        request.secretStores
      );
      keyPassSecret = resolveConfiguredSecret(
        androidSigning.keyPasswordSecretRef,
        "signing.android.keyPasswordSecretRef",
        "release_sign",
        request.secretStores
      );
      knownSecrets.push(keystorePathSecret, keystorePassSecret, keyAliasSecret, keyPassSecret);
    } catch (error) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_CREDENTIALS_MISSING",
        summary: `Signing credentials could not be resolved from secret store: ${error instanceof Error ? error.message : "missing secret"}`,
        signingKeyRole: expectedCert.keyRole,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    const keystoreFilePath = resolve(keystorePathSecret.expose());
    let keystoreInspection;
    try {
      keystoreInspection = inspectPathLstat(keystoreFilePath);
    } catch {
      keystoreInspection = null;
    }
    if (
      keystoreInspection === null ||
      keystoreInspection.status !== "present" ||
      keystoreInspection.stats.isSymbolicLink() ||
      !keystoreInspection.stats.isFile()
    ) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_CREDENTIALS_MISSING",
        summary: "Resolved Android keystore file does not exist as a regular non-symlink file on disk.",
        signingKeyRole: expectedCert.keyRole,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    ensureSafeDirectoryNoSymlinks(dirname(signedPath), "Signed output parent directory");
    const workingDir = mkdtempSync(resolve(dirname(signedPath), ".factory-sign-work-"));
    const ksPassEnvVar = "FACTORY_SIGN_KS_PASS_EPHEMERAL";
    const keyPassEnvVar = "FACTORY_SIGN_KEY_PASS_EPHEMERAL";
    const signingSubprocessEnv: Readonly<Record<string, string>> = {
      [ksPassEnvVar]: keystorePassSecret.expose(),
      [keyPassEnvVar]: keyPassSecret.expose()
    };
    const excludedSecretEnvKeys = collectConfiguredSecretEnvKeys(request.factoryConfig);

    // V4R-002: Explicitly enforce Profile B (`signing_verify`) for non-signing tools
    // (`zipalign`, `apksigner verify`, `jarsigner -verify`, `keytool`) and Profile C
    // (`signing_execute`) with ephemeral passwords ONLY for `apksigner sign` / `jarsigner` sign.
    const verifySubprocessEnv = buildSanitizedSubprocessEnv({
      profile: "signing_verify",
      parentEnv: env,
      excludedKeys: excludedSecretEnvKeys,
      platform: process.platform
    });
    const executeSubprocessEnv = buildSanitizedSubprocessEnv({
      profile: "signing_execute",
      parentEnv: env,
      ephemeralSigningEnv: signingSubprocessEnv,
      excludedKeys: excludedSecretEnvKeys,
      platform: process.platform
    });

    const runOptions = (
      timeoutMs: number,
      withSecrets: boolean
    ): {
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly abortSignal?: AbortSignal;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly envProfile: SubprocessEnvProfile;
      readonly sourceEnv: Readonly<Record<string, string | undefined>>;
      readonly ephemeralSigningEnv?: Readonly<Record<string, string>>;
      readonly excludedEnvKeys: readonly string[];
    } => ({
      cwd: workingDir,
      timeoutMs,
      ...(request.abortSignal !== undefined ? { abortSignal: request.abortSignal } : {}),
      envProfile: withSecrets ? "signing_execute" : "signing_verify",
      sourceEnv: env,
      excludedEnvKeys: excludedSecretEnvKeys,
      env: withSecrets ? executeSubprocessEnv : verifySubprocessEnv,
      ...(withSecrets ? { ephemeralSigningEnv: signingSubprocessEnv } : {})
    });

    try {
      let verifiedWorkingOutputPath: string;
      let verifiedSignerSha256: string;
      let verifiedSignerSubject: string | null = null;
      let strippedExistingSignatureFiles: readonly string[] = [];
      let apkAlignedBeforeSigning: boolean | null = null;

      if (request.artifactFormat === "apk") {
        // APK sequence (Android official documentation):
        //   Verified source APK -> isolated copy -> zipalign -p -f 4 -> zipalign -c -v -p 4
        //   -> apksigner sign -> apksigner verify --verbose --print-certs -> cert verification.
        // NEVER align after signing.
        const zipalignExe =
          request.zipalignPath ??
          androidSigning.zipalignPath ??
          discoverBuildToolsBinary(env, process.platform === "win32" ? "zipalign.exe" : "zipalign") ??
          "zipalign";
        const apksignerExe =
          request.apksignerPath ??
          androidSigning.apksignerPath ??
          discoverBuildToolsBinary(env, process.platform === "win32" ? "apksigner.bat" : "apksigner") ??
          "apksigner";

        const workingSourceApk = resolve(workingDir, `source-${basename(sourcePath)}`);
        const workingAlignedApk = resolve(workingDir, "aligned.apk");
        const workingSignedApk = resolve(workingDir, "signed.apk");

        copyFileSync(sourcePath, workingSourceApk);

        const cancelledBeforeAlign = checkCancelled(sourceSha256, expectedCert.keyRole, false);
        if (cancelledBeforeAlign !== null) {
          return cancelledBeforeAlign;
        }

        const alignOut = await runner.run(
          zipalignExe,
          ["-p", "-f", "4", workingSourceApk, workingAlignedApk],
          runOptions(120_000, false)
        );
        if (alignOut.aborted === true || alignOut.terminationKind === "aborted") {
          return finish({
            status: "BLOCKED",
            executed: alignOut.executed,
            errorCode: "REL_SIGNING_CANCELLED",
            summary: "zipalign was cancelled prior to APK signing.",
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning: false
          });
        }
        if (!alignOut.executed) {
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
            summary: `zipalign tool unavailable (${alignOut.spawnError ?? "spawn failed"}); APK alignment is required before apksigner.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning: false
          });
        }
        if (alignOut.exitCode !== 0 || !existsSync(workingAlignedApk)) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_ALIGNMENT_FAILED",
            summary: `zipalign preparation failed (exit=${String(alignOut.exitCode)}): ${alignOut.stderr || alignOut.stdout}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning: false
          });
        }

        const alignVerifyOut = await runner.run(
          zipalignExe,
          ["-c", "-v", "-p", "4", workingAlignedApk],
          runOptions(60_000, false)
        );
        if (alignVerifyOut.aborted === true || alignVerifyOut.terminationKind === "aborted") {
          return finish({
            status: "BLOCKED",
            executed: true,
            errorCode: "REL_SIGNING_CANCELLED",
            summary: "zipalign verification was cancelled prior to APK signing.",
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning: false
          });
        }
        if (!alignVerifyOut.executed || alignVerifyOut.exitCode !== 0) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_ALIGNMENT_FAILED",
            summary: `zipalign -c verification failed (exit=${String(alignVerifyOut.exitCode)}): ${alignVerifyOut.stderr || alignVerifyOut.stdout}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning: false
          });
        }
        apkAlignedBeforeSigning = true;

        const cancelledBeforeSign = checkCancelled(sourceSha256, expectedCert.keyRole, true);
        if (cancelledBeforeSign !== null) {
          return cancelledBeforeSign;
        }

        const signOut = await runner.run(
          apksignerExe,
          [
            "sign",
            "--ks",
            keystoreFilePath,
            "--ks-key-alias",
            keyAliasSecret.expose(),
            "--ks-pass",
            `env:${ksPassEnvVar}`,
            "--key-pass",
            `env:${keyPassEnvVar}`,
            "--out",
            workingSignedApk,
            workingAlignedApk
          ],
          runOptions(120_000, true)
        );
        if (signOut.aborted === true || signOut.terminationKind === "aborted") {
          return finish({
            status: "BLOCKED",
            executed: signOut.executed,
            errorCode: "REL_SIGNING_CANCELLED",
            summary: "apksigner sign was cancelled before completion.",
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }
        if (!signOut.executed) {
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
            summary: `apksigner tool unavailable (${signOut.spawnError ?? "spawn failed"}).`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }
        if (signOut.exitCode !== 0 || !existsSync(workingSignedApk)) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNING_EXECUTION_FAILED",
            summary: `apksigner sign failed (exit=${String(signOut.exitCode)}): ${signOut.stderr || signOut.stdout}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }

        const verifyOut = await runner.run(
          apksignerExe,
          ["verify", "--verbose", "--print-certs", workingSignedApk],
          runOptions(60_000, false)
        );
        if (verifyOut.aborted === true || verifyOut.terminationKind === "aborted") {
          return finish({
            status: "BLOCKED",
            executed: true,
            errorCode: "REL_SIGNING_CANCELLED",
            summary: "apksigner verify was cancelled before certificate verification completed.",
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }
        if (!verifyOut.executed || verifyOut.exitCode !== 0) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `apksigner verify failed (exit=${String(verifyOut.exitCode)}): ${verifyOut.stderr || verifyOut.stdout}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }

        const parsedApkVerify = parseApksignerVerifyOutput(verifyOut.stdout, verifyOut.stderr);
        if (!parsedApkVerify.verified) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `apksigner certificate verification failed: ${parsedApkVerify.failureReason ?? "unverified APK signature"}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }
        if (parsedApkVerify.signers.length !== 1) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_UNEXPECTED_SIGNER_REMAINING",
            summary: `Signed APK contains ${parsedApkVerify.signers.length} signer(s); expected exactly 1 authorized signer.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }

        const apkSigner = parsedApkVerify.signers[0]!;
        if (
          allowedDebugFingerprints.has(apkSigner.sha256Fingerprint) ||
          (apkSigner.dn !== null &&
            /CN\s*=\s*Android Debug/i.test(apkSigner.dn) &&
            /O\s*=\s*Android/i.test(apkSigner.dn))
        ) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_DEBUG_SIGNER_REMAINING",
            summary: `Signed APK is signed by an Android Debug certificate (${apkSigner.sha256Fingerprint}); refusing production_signed registration.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }
        if (apkSigner.sha256Fingerprint !== expectedCert.expectedSha256) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_CERT_FINGERPRINT_MISMATCH",
            summary: `Signed APK certificate SHA-256 (${apkSigner.sha256Fingerprint}) does not match expected ${expectedCert.sourceDescription} (${expectedCert.expectedSha256}).`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            apkAlignedBeforeSigning
          });
        }

        verifiedWorkingOutputPath = workingSignedApk;
        verifiedSignerSha256 = apkSigner.sha256Fingerprint;
        verifiedSignerSubject = apkSigner.dn;
      } else {
        // AAB sequence (V3R-001):
        //   Verified source AAB -> isolated sanitized working copy (old debug signature material
        //   stripped, MANIFEST.MF digests stripped, non-signature META-INF preserved) ->
        //   sanitized archive integrity verified -> jarsigner -> jarsigner -verify -strict -verbose -certs ->
        //   direct ZIP/PKCS#7 single-signer X.509 certificate verification (+ keytool cross-check) ->
        //   exact expected SHA-256 fingerprint match + zero debug/unauthorized signers remaining.
        const jarsignerExe =
          request.jarsignerPath ??
          androidSigning.jarsignerPath ??
          discoverJdkBinary(env, process.platform === "win32" ? "jarsigner.exe" : "jarsigner") ??
          "jarsigner";
        const explicitKeytool =
          request.keytoolPath ??
          androidSigning.keytoolPath ??
          resolveSiblingKeytoolFromJarsigner(jarsignerExe) ??
          discoverJdkBinary(env, process.platform === "win32" ? "keytool.exe" : "keytool");

        const workingAabPath = resolve(workingDir, "working-resign.aab");
        let sanitizedResult;
        try {
          sanitizedResult = sanitizeAabArchiveForResigning(sourcePath, workingAabPath);
        } catch (error) {
          const code: ReleaseGateErrorCode =
            error instanceof ArchiveSecurityError ? error.code : "REL_ARCHIVE_CORRUPT_OR_UNSAFE";
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: code,
            summary: `Failed to sanitize AAB working copy for re-signing: ${error instanceof Error ? error.message : String(error)}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
        strippedExistingSignatureFiles = sanitizedResult.removedSignatureEntries;

        const cancelledBeforeJarSign = checkCancelled(
          sourceSha256,
          expectedCert.keyRole,
          false,
          strippedExistingSignatureFiles
        );
        if (cancelledBeforeJarSign !== null) {
          return cancelledBeforeJarSign;
        }

        const signOut = await runner.run(
          jarsignerExe,
          [
            ...JDK_ENGLISH_LOCALE_ARGS,
            "-sigalg",
            resolvedAabSigAlg,
            "-digestalg",
            "SHA-256",
            "-keystore",
            keystoreFilePath,
            "-storepass:env",
            ksPassEnvVar,
            "-keypass:env",
            keyPassEnvVar,
            workingAabPath,
            keyAliasSecret.expose()
          ],
          runOptions(120_000, true)
        );

        if (signOut.aborted === true || signOut.terminationKind === "aborted") {
          return finish({
            status: "BLOCKED",
            executed: signOut.executed,
            errorCode: "REL_SIGNING_CANCELLED",
            summary: "jarsigner signing was cancelled before completion.",
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }
        if (!signOut.executed) {
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
            summary: `jarsigner tool unavailable (${signOut.spawnError ?? "spawn failed"}).`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }
        if (signOut.exitCode !== 0) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNING_EXECUTION_FAILED",
            summary: `jarsigner failed for AAB (exit=${String(signOut.exitCode)}): ${signOut.stderr || signOut.stdout}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        const verifyOut = await runner.run(
          jarsignerExe,
          [...JDK_ENGLISH_LOCALE_ARGS, "-verify", "-strict", "-verbose", "-certs", workingAabPath],
          runOptions(60_000, false)
        );
        if (verifyOut.aborted === true || verifyOut.terminationKind === "aborted") {
          return finish({
            status: "BLOCKED",
            executed: true,
            errorCode: "REL_SIGNING_CANCELLED",
            summary: "jarsigner verification was cancelled prior to certificate validation.",
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }
        if (!verifyOut.executed || verifyOut.exitCode !== 0) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `jarsigner -verify -strict failed for signed AAB (exit=${String(verifyOut.exitCode)}): ${verifyOut.stderr || verifyOut.stdout}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        const parsedJarVerify = parseJarsignerVerifyOutput(verifyOut.stdout, verifyOut.stderr);
        if (!parsedJarVerify.verified) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `jarsigner verification output check failed: ${parsedJarVerify.failureReason ?? "unverified AAB"}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }
        if (parsedJarVerify.distinctSignerDns.length > 1) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_UNEXPECTED_SIGNER_REMAINING",
            summary: `jarsigner -verify reported ${parsedJarVerify.distinctSignerDns.length} distinct signer identities in signed AAB; expected exactly 1.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        // Direct cryptographic inspection of the signed AAB archive:
        // Never infer signer identity from jarsigner exit code 0 alone (V3R-001 Section 6.D).
        let postAabInspection;
        try {
          postAabInspection = inspectAabArchive(workingAabPath);
        } catch (error) {
          const code: ReleaseGateErrorCode =
            error instanceof ArchiveSecurityError ? error.code : "REL_ARCHIVE_CORRUPT_OR_UNSAFE";
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: code,
            summary: `Signed AAB post-signing archive inspection failed: ${error instanceof Error ? error.message : String(error)}`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        if (
          postAabInspection.signatureSets.length !== 1 ||
          postAabInspection.customSigEntries.length !== 0
        ) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_UNEXPECTED_SIGNER_REMAINING",
            summary: `Signed AAB contains ${postAabInspection.signatureSets.length} signature set(s) and ${postAabInspection.customSigEntries.length} custom SIG-* entries (${postAabInspection.allSignatureEntryNames.join(", ") || "none"}); expected exactly 1 authorized signature set.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        const finalSigSet = postAabInspection.signatureSets[0]!;
        if (finalSigSet.signers.length !== 1) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_UNEXPECTED_SIGNER_REMAINING",
            summary: `Signed AAB signature block "${finalSigSet.blockEntryName}" contains ${finalSigSet.signers.length} SignerInfo records; expected exactly 1.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        const finalSigner = finalSigSet.signers[0]!;
        if (isAndroidDebugCertificate(finalSigner, allowedDebugFingerprints)) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_DEBUG_SIGNER_REMAINING",
            summary: `Signed AAB contains an Android Debug signer (${finalSigner.sha256Fingerprint}); refusing production_signed registration.`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        if (finalSigner.sha256Fingerprint !== expectedCert.expectedSha256) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_CERT_FINGERPRINT_MISMATCH",
            summary: `Signed AAB signer certificate SHA-256 (${finalSigner.sha256Fingerprint}) does not match expected ${expectedCert.sourceDescription} (${expectedCert.expectedSha256}).`,
            signingKeyRole: expectedCert.keyRole,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false,
            strippedExistingSignatureFiles
          });
        }

        if (finalSigner.publicKeyAlgorithm !== undefined && finalSigner.publicKeyAlgorithm !== null) {
          const postAlgCheck = resolveAabSignatureAlgorithmFromPublicKeyType(
            finalSigner.publicKeyAlgorithm
          );
          if (!postAlgCheck.ok || postAlgCheck.algorithm !== resolvedAabSigAlg) {
            return finish({
              status: "FAIL",
              executed: true,
              errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
              summary: postAlgCheck.ok
                ? `Signed AAB certificate public key algorithm "${finalSigner.publicKeyAlgorithm}" expects "${postAlgCheck.algorithm}", which disagrees with jarsigner -sigalg "${resolvedAabSigAlg}".`
                : postAlgCheck.reason,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false,
              strippedExistingSignatureFiles
            });
          }
        }

        // Cross-check with JDK `keytool -printcert -rfc -jarfile` when keytool is configured/discovered.
        // Uses Profile B (`signing_verify`, zero signing passwords) + explicit English JVM locale args.
        if (explicitKeytool !== null) {
          const keytoolOut = await runner.run(
            explicitKeytool,
            ["-printcert", ...JDK_ENGLISH_LOCALE_ARGS, "-rfc", "-jarfile", workingAabPath],
            runOptions(60_000, false)
          );
          if (keytoolOut.aborted === true || keytoolOut.terminationKind === "aborted") {
            return finish({
              status: "BLOCKED",
              executed: true,
              errorCode: "REL_SIGNING_CANCELLED",
              summary: "keytool certificate cross-check was cancelled prior to completion.",
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false,
              strippedExistingSignatureFiles
            });
          }
          if (!keytoolOut.executed || keytoolOut.exitCode !== 0) {
            return finish({
              status: "FAIL",
              executed: true,
              errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
              summary: `keytool -printcert -rfc -jarfile failed (exit=${String(keytoolOut.exitCode)}): ${keytoolOut.stderr || keytoolOut.stdout}`,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false,
              strippedExistingSignatureFiles
            });
          }
          let keytoolSigners: readonly VerifiedSignerCertificateInfo[];
          try {
            keytoolSigners = parseKeytoolPrintcertJarfileOutput(keytoolOut.stdout);
          } catch (error) {
            return finish({
              status: "FAIL",
              executed: true,
              errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
              summary: `Failed to parse keytool certificate output: ${error instanceof Error ? error.message : String(error)}`,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false,
              strippedExistingSignatureFiles
            });
          }
          if (keytoolSigners.length !== 1) {
            return finish({
              status: "FAIL",
              executed: true,
              errorCode: "REL_UNEXPECTED_SIGNER_REMAINING",
              summary: `keytool reported ${keytoolSigners.length} signer(s) on signed AAB; expected exactly 1.`,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false,
              strippedExistingSignatureFiles
            });
          }
          if (keytoolSigners[0]!.sha256Fingerprint !== expectedCert.expectedSha256) {
            return finish({
              status: "FAIL",
              executed: true,
              errorCode: "REL_CERT_FINGERPRINT_MISMATCH",
              summary: `keytool signer certificate SHA-256 (${keytoolSigners[0]!.sha256Fingerprint}) does not match expected ${expectedCert.sourceDescription} (${expectedCert.expectedSha256}).`,
              signingKeyRole: expectedCert.keyRole,
              sourceArtifactSha256: sourceSha256,
              signedArtifactPath: null,
              signedArtifactSha256: null,
              signatureVerified: false,
              strippedExistingSignatureFiles
            });
          }
        }

        verifiedWorkingOutputPath = workingAabPath;
        verifiedSignerSha256 = finalSigner.sha256Fingerprint;
        verifiedSignerSubject = finalSigner.subject;
      }

      const cancelledBeforeCommit = checkCancelled(
        sourceSha256,
        expectedCert.keyRole,
        true,
        strippedExistingSignatureFiles
      );
      if (cancelledBeforeCommit !== null) {
        return cancelledBeforeCommit;
      }

      // Compute verified SHA-256 before exclusive commit, then verify final non-symlink destination SHA-256.
      const workingSha256 = await sha256File(verifiedWorkingOutputPath);
      let committedDestinationIdentity: FileIdentitySnapshot | null = null;
      try {
        committedDestinationIdentity = commitWorkingArtifactToDestination(
          verifiedWorkingOutputPath,
          signedPath,
          request.abortSignal
        );
      } catch (error) {
        const isCancelled =
          error instanceof ExclusiveCommitError && error.kind === "cancelled";
        const isCollisionOrSymlink =
          error instanceof ExclusiveCommitError &&
          (error.kind === "collision" || error.kind === "symlink");
        return finish({
          status: isCancelled ? "BLOCKED" : "FAIL",
          executed: true,
          errorCode: isCancelled
            ? "REL_SIGNING_CANCELLED"
            : isCollisionOrSymlink
              ? "REL_OUTPUT_OVERWRITE_FORBIDDEN"
              : "REL_SIGNING_EXECUTION_FAILED",
          summary: `Failed to commit verified signed artifact to "${signedPath}": ${error instanceof Error ? error.message : String(error)}`,
          signingKeyRole: expectedCert.keyRole,
          sourceArtifactSha256: sourceSha256,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false,
          strippedExistingSignatureFiles,
          apkAlignedBeforeSigning
        });
      }

      let finalSha256: string;
      try {
        const postCommitLstat = inspectPathLstat(signedPath);
        if (
          postCommitLstat.status !== "present" ||
          postCommitLstat.stats.isSymbolicLink() ||
          !postCommitLstat.stats.isFile()
        ) {
          throw new Error("Committed output path is missing or no longer a regular non-symlink file.");
        }
        finalSha256 = await sha256File(signedPath);
      } catch (error) {
        if (committedDestinationIdentity !== null) {
          unlinkRegularFileIfIdentityMatchesSync(signedPath, committedDestinationIdentity);
        }
        return finish({
          status: "FAIL",
          executed: true,
          errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
          summary: `Post-write output integrity check failed: ${error instanceof Error ? error.message : String(error)}`,
          signingKeyRole: expectedCert.keyRole,
          sourceArtifactSha256: sourceSha256,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false,
          strippedExistingSignatureFiles,
          apkAlignedBeforeSigning
        });
      }

      if (finalSha256 !== workingSha256) {
        if (committedDestinationIdentity !== null) {
          unlinkRegularFileIfIdentityMatchesSync(signedPath, committedDestinationIdentity);
        }
        return finish({
          status: "FAIL",
          executed: true,
          errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
          summary: "Post-write output SHA-256 verification failed; identity-verified corrupted output artifact removed.",
          signingKeyRole: expectedCert.keyRole,
          sourceArtifactSha256: sourceSha256,
          signedArtifactPath: null,
          signedArtifactSha256: null,
          signatureVerified: false,
          strippedExistingSignatureFiles,
          apkAlignedBeforeSigning
        });
      }

      return finish({
        status: "PASS",
        executed: true,
        errorCode: null,
        summary: `Signed and cryptographically verified ${request.artifactFormat.toUpperCase()} via ${signingTool} (${expectedCert.sourceDescription}; signerSha256=${verifiedSignerSha256.slice(0, 12)}...; artifactSha256=${finalSha256.slice(0, 12)}...); NOT published (separate publishing approval required).`,
        signingKeyRole: expectedCert.keyRole,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: signedPath,
        signedArtifactSha256: finalSha256,
        signatureVerified: true,
        verifiedSignerSha256,
        verifiedSignerSubject,
        strippedExistingSignatureFiles,
        apkAlignedBeforeSigning
      });
    } finally {
      try {
        rmSync(workingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of ephemeral working directory.
      }
    }
  }
}
