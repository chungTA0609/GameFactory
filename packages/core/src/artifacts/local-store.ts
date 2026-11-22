import { createHash, randomUUID } from "node:crypto";
import {
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { ArtifactStoreError } from "./errors.js";
import {
  assertNoSymlinkInRootChain,
  assertPathAbsentAndNotSymlink,
  assertRegularNonSymlinkFile,
  ensureSafeDirectoryNoSymlinks,
  inspectPathLstat
} from "./fs-guard.js";
import {
  PRODUCT_ARTIFACT_TYPES,
  type ArtifactRetentionCleanupResult,
  type ArtifactRetentionPolicy,
  type ArtifactStoragePort,
  type ProductArtifactType,
  type ResolvedStoredArtifactResult,
  type ResolveSignedOutputPathInput,
  type ResolveStoredArtifactPathOptions,
  type StoredArtifactDescriptor,
  type StoreLocalArtifactInput,
  type VerifyArtifactIntegrityResult
} from "./types.js";

const ALLOWED_TYPES = new Set<string>(PRODUCT_ARTIFACT_TYPES);
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const FORBIDDEN_SECRET_EXTENSIONS = new Set([
  ".jks",
  ".keystore",
  ".p12",
  ".pfx",
  ".pem",
  ".key",
  ".cer",
  ".crt",
  ".mobileprovision",
  ".p8",
  ".env"
]);

async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function assertNotSecretFileName(fileName: string): void {
  const lower = fileName.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) {
    throw new ArtifactStoreError(
      "ART_FORBIDDEN_SECRET_MATERIAL",
      `Refusing to store potential secret/environment file "${fileName}" in artifact store.`
    );
  }
  for (const ext of FORBIDDEN_SECRET_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      throw new ArtifactStoreError(
        "ART_FORBIDDEN_SECRET_MATERIAL",
        `Refusing to store signing/credential file "${fileName}" (${ext}) in artifact store.`
      );
    }
  }
}

function sanitizeSlug(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!SLUG_PATTERN.test(trimmed) || trimmed.includes("..")) {
    throw new ArtifactStoreError(
      "ART_INVALID_INPUT",
      `Invalid ${label} "${raw}" for artifact storage path.`
    );
  }
  return trimmed;
}

function sanitizeFileName(raw: string): string {
  const clean = basename(raw.trim());
  if (!SAFE_FILENAME_PATTERN.test(clean) || clean.includes("..")) {
    throw new ArtifactStoreError(
      "ART_INVALID_INPUT",
      `Unsafe artifact file name "${raw}".`
    );
  }
  assertNotSecretFileName(clean);
  return clean;
}

function assertNoSymlinkInChain(rootDir: string, targetPath: string): void {
  assertNoSymlinkInRootChain(rootDir, targetPath);
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Strictly validates a relative POSIX `storageRef` inside a `local_fs` artifact store (V3R-003).
 *
 * Rejects:
 * - Empty/whitespace/control characters
 * - Absolute paths (leading `/` or `\`)
 * - UNC paths (`\\...` or `//...`)
 * - Windows drive-letter paths (`C:...`) or any colon `:` / backslash `\`
 * - Empty segments (`a//b`), `.` or `..` traversal segments
 * - Secret/credential file extensions
 * - Optional scope mismatch (`expectedProjectKey`, `expectedFeatureId`, `expectedArtifactType`)
 */
export function validateRelativeStorageRef(
  storageRef: string,
  expectedScope?: {
    readonly projectKey?: string;
    readonly featureId?: string;
    readonly artifactType?: ProductArtifactType;
  }
): { readonly normalizedRef: string; readonly segments: readonly string[] } {
  if (typeof storageRef !== "string" || storageRef.trim().length === 0) {
    throw new ArtifactStoreError(
      "ART_INVALID_INPUT",
      "Artifact storageRef must be a non-empty relative path."
    );
  }
  if (storageRef !== storageRef.trim() || CONTROL_CHAR_RE.test(storageRef)) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Artifact storageRef "${storageRef}" contains leading/trailing whitespace or control characters.`
    );
  }
  if (
    storageRef.startsWith("/") ||
    storageRef.startsWith("\\") ||
    storageRef.startsWith("//") ||
    storageRef.startsWith("\\\\")
  ) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Absolute or UNC artifact storageRef "${storageRef}" is forbidden where a store-relative reference is required.`
    );
  }
  if (/^[A-Za-z]:/.test(storageRef) || storageRef.includes(":") || storageRef.includes("\\")) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Artifact storageRef "${storageRef}" contains forbidden drive-letter, colon, or backslash characters.`
    );
  }

  const segments = storageRef.split("/");
  if (segments.length === 0) {
    throw new ArtifactStoreError("ART_INVALID_INPUT", "Artifact storageRef has no path segments.");
  }
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("..")) {
      throw new ArtifactStoreError(
        "ART_PATH_ESCAPE",
        `Artifact storageRef "${storageRef}" contains empty or path-traversal segment "${seg}".`
      );
    }
  }

  const leafName = segments[segments.length - 1]!;
  assertNotSecretFileName(leafName);

  if (expectedScope?.projectKey !== undefined) {
    const safeProject = sanitizeSlug(expectedScope.projectKey, "projectKey");
    if (segments[0] !== safeProject) {
      throw new ArtifactStoreError(
        "ART_PATH_ESCAPE",
        `Artifact storageRef "${storageRef}" does not belong to active project bucket "${safeProject}".`
      );
    }
  }
  if (expectedScope?.featureId !== undefined) {
    const safeFeature = sanitizeSlug(expectedScope.featureId, "featureId");
    if (segments[1] !== safeFeature) {
      throw new ArtifactStoreError(
        "ART_PATH_ESCAPE",
        `Artifact storageRef "${storageRef}" does not belong to active feature bucket "${safeFeature}".`
      );
    }
  }
  if (expectedScope?.artifactType !== undefined) {
    if (segments[2] !== expectedScope.artifactType) {
      throw new ArtifactStoreError(
        "ART_PATH_ESCAPE",
        `Artifact storageRef "${storageRef}" does not match expected artifact type bucket "${expectedScope.artifactType}".`
      );
    }
  }

  return { normalizedRef: segments.join("/"), segments };
}

/**
 * Safe, content-addressed local artifact store (FCT-P2-04).
 *
 * Guarantees:
 * - Only approved product artifact types (`apk`, `aab`, `ipa`, `source_ref`, `asset_ref`, `unity_scene`, `unity_prefab`).
 * - Refuses signing/credential files (`.jks`, `.keystore`, `.p12`, `.pem`, `.mobileprovision`, `.env`).
 * - Canonical path confinement + symlink rejection.
 * - Collision-safe layout `<root>/<projectKey>/<featureId>/<artifactType>/<sha256_prefix_16>/<fileName>`.
 * - Atomic temp-copy -> SHA-256 verify -> rename.
 * - Safe retention pruning that never touches unrelated directories or protected release artifacts.
 */
export class LocalContentAddressedArtifactStore implements ArtifactStoragePort {
  public readonly backend = "local_fs" as const;
  readonly #rootDir: string;

  public constructor(rootDirectory: string) {
    const trimmed = rootDirectory.trim();
    if (trimmed.length === 0) {
      throw new ArtifactStoreError("ART_INVALID_INPUT", "Artifact store root directory must be non-empty.");
    }
    const resolved = resolve(trimmed);
    const rootInspection = inspectPathLstat(resolved);
    if (rootInspection.status === "present" && rootInspection.stats.isSymbolicLink()) {
      throw new ArtifactStoreError(
        "ART_SYMLINK_FORBIDDEN",
        `Artifact store root "${resolved}" is a symlink/reparse point (live or dangling); refusing initialization.`
      );
    }
    this.#rootDir = ensureSafeDirectoryNoSymlinks(resolved, "Artifact store root");
  }

  public get rootDirectory(): string {
    return this.#rootDir;
  }

  public async storeArtifactFile(
    input: StoreLocalArtifactInput
  ): Promise<StoredArtifactDescriptor> {
    if (!ALLOWED_TYPES.has(input.artifactType)) {
      throw new ArtifactStoreError(
        "ART_UNSUPPORTED_TYPE",
        `Unsupported product artifact type "${String(input.artifactType)}".`
      );
    }

    const projectKey = sanitizeSlug(input.projectKey, "projectKey");
    const featureId = sanitizeSlug(input.featureId, "featureId");
    const sourcePath = resolve(input.sourceFilePath);

    assertRegularNonSymlinkFile(sourcePath, "Source artifact");

    const fileName = sanitizeFileName(input.preferredFileName ?? basename(sourcePath));
    const sha256 = await computeFileSha256(sourcePath);
    if (
      input.expectedSha256 !== undefined &&
      input.expectedSha256.toLowerCase() !== sha256.toLowerCase()
    ) {
      throw new ArtifactStoreError(
        "ART_HASH_MISMATCH",
        `Source artifact SHA-256 mismatch: expected ${input.expectedSha256}, actual ${sha256}.`
      );
    }

    const shaPrefix = sha256.slice(0, 16);
    const storageRef = `${projectKey}/${featureId}/${input.artifactType}/${shaPrefix}/${fileName}`;
    const destPath = resolve(this.#rootDir, projectKey, featureId, input.artifactType, shaPrefix, fileName);

    assertNoSymlinkInChain(this.#rootDir, destPath);
    ensureSafeDirectoryNoSymlinks(dirname(destPath), "Artifact storage bucket directory");

    const destInspection = inspectPathLstat(destPath);
    if (destInspection.status === "present") {
      if (destInspection.stats.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `Destination artifact path "${storageRef}" is a symlink/reparse point (live or dangling); refusing overwrite.`
        );
      }
      if (!destInspection.stats.isFile()) {
        throw new ArtifactStoreError(
          "ART_COLLISION_DETECTED",
          `Destination artifact path "${storageRef}" exists and is not a regular file.`
        );
      }
      const existingSha = await computeFileSha256(destPath);
      if (existingSha === sha256) {
        return {
          storageBackend: "local_fs",
          storageRef,
          absolutePath: destPath,
          fileName,
          byteLength: destInspection.stats.size,
          sha256,
          deduplicated: true
        };
      }
      throw new ArtifactStoreError(
        "ART_COLLISION_DETECTED",
        `Content collision at "${storageRef}": existing SHA-256 ${existingSha} differs from ${sha256}.`
      );
    }

    const tempPath = resolve(dirname(destPath), `.tmp-${randomUUID()}-${fileName}`);
    try {
      copyFileSync(sourcePath, tempPath, fsConstants.COPYFILE_EXCL);
      const writtenSha = await computeFileSha256(tempPath);
      if (writtenSha !== sha256) {
        throw new ArtifactStoreError(
          "ART_HASH_MISMATCH",
          `Post-copy SHA-256 verification failed for "${storageRef}".`
        );
      }
      const preRenameDest = inspectPathLstat(destPath);
      if (preRenameDest.status === "present") {
        if (preRenameDest.stats.isSymbolicLink()) {
          throw new ArtifactStoreError(
            "ART_SYMLINK_FORBIDDEN",
            `Destination artifact path "${storageRef}" became a symlink/reparse point before commit.`
          );
        }
        const racedSha = await computeFileSha256(destPath);
        if (racedSha === sha256) {
          rmSync(tempPath, { force: true });
          return {
            storageBackend: "local_fs",
            storageRef,
            absolutePath: destPath,
            fileName,
            byteLength: preRenameDest.stats.size,
            sha256,
            deduplicated: true
          };
        }
        throw new ArtifactStoreError(
          "ART_COLLISION_DETECTED",
          `Concurrent content collision at "${storageRef}": existing SHA-256 ${racedSha} differs from ${sha256}.`
        );
      }
      renameSync(tempPath, destPath);
    } catch (error) {
      try {
        rmSync(tempPath, { force: true });
      } catch {}
      if (error instanceof ArtifactStoreError) {
        throw error;
      }
      throw new ArtifactStoreError(
        "ART_IO_FAILED",
        `Failed to store artifact "${storageRef}": ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }

    const finalStats = assertRegularNonSymlinkFile(destPath, `Stored artifact "${storageRef}"`);
    return {
      storageBackend: "local_fs",
      storageRef,
      absolutePath: destPath,
      fileName,
      byteLength: finalStats.size,
      sha256,
      deduplicated: false
    };
  }

  /**
   * Authoritatively resolves a relative `storageRef` inside this store's canonical `rootDirectory`
   * (V3R-003), enforcing strict relative-path validation, `lstatSync`-first live & dangling
   * symlink/junction rejection across every path segment, and canonical `realpathSync.native`
   * containment inside `this.#rootDir`.
   */
  public resolveStoredArtifactPath(
    storageRef: string,
    options: ResolveStoredArtifactPathOptions = {}
  ): string {
    const { segments } = validateRelativeStorageRef(storageRef, {
      ...(options.expectedProjectKey !== undefined
        ? { projectKey: options.expectedProjectKey }
        : {}),
      ...(options.expectedFeatureId !== undefined ? { featureId: options.expectedFeatureId } : {}),
      ...(options.expectedArtifactType !== undefined
        ? { artifactType: options.expectedArtifactType }
        : {})
    });

    const targetPath = resolve(this.#rootDir, ...segments);
    assertNoSymlinkInChain(this.#rootDir, targetPath);

    const targetInspection = inspectPathLstat(targetPath);
    if (options.requireExists !== false) {
      if (targetInspection.status === "missing") {
        throw new ArtifactStoreError(
          "ART_SOURCE_MISSING",
          `Stored artifact missing at "${storageRef}" within artifact root "${this.#rootDir}".`
        );
      }
      if (targetInspection.stats.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `Stored artifact "${storageRef}" is a symlink/reparse point; refusing access.`
        );
      }
      if (!targetInspection.stats.isFile()) {
        throw new ArtifactStoreError(
          "ART_INVALID_INPUT",
          `Stored artifact "${storageRef}" is not a regular file.`
        );
      }
      const canonical = realpathSync.native(targetPath);
      const canonicalRel = relative(this.#rootDir, canonical);
      if (canonicalRel.startsWith("..") || isAbsolute(canonicalRel)) {
        throw new ArtifactStoreError(
          "ART_PATH_ESCAPE",
          `Canonical path "${canonical}" for storageRef "${storageRef}" escapes artifact root "${this.#rootDir}".`
        );
      }
      return canonical;
    }

    if (targetInspection.status === "present") {
      if (targetInspection.stats.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `Stored artifact "${storageRef}" is a symlink/reparse point (live or dangling); refusing access.`
        );
      }
      const canonical = realpathSync.native(targetPath);
      const canonicalRel = relative(this.#rootDir, canonical);
      if (canonicalRel.startsWith("..") || isAbsolute(canonicalRel)) {
        throw new ArtifactStoreError(
          "ART_PATH_ESCAPE",
          `Canonical path "${canonical}" for storageRef "${storageRef}" escapes artifact root "${this.#rootDir}".`
        );
      }
      return canonical;
    }

    return targetPath;
  }

  /**
   * Resolves a stored artifact inside this store AND verifies that it exists as a regular
   * non-symlink file whose on-disk SHA-256 matches `expectedSha256` (V3R-003).
   */
  public async resolveAndVerifyStoredArtifact(input: {
    readonly storageRef: string;
    readonly expectedSha256: string;
    readonly expectedProjectKey?: string;
    readonly expectedFeatureId?: string;
    readonly expectedArtifactType?: ProductArtifactType;
  }): Promise<ResolvedStoredArtifactResult> {
    if (!SHA256_PATTERN.test(input.expectedSha256)) {
      throw new ArtifactStoreError(
        "ART_INVALID_INPUT",
        `Expected artifact SHA-256 "${input.expectedSha256}" is malformed.`
      );
    }
    const absolutePath = this.resolveStoredArtifactPath(input.storageRef, {
      ...(input.expectedProjectKey !== undefined
        ? { expectedProjectKey: input.expectedProjectKey }
        : {}),
      ...(input.expectedFeatureId !== undefined ? { expectedFeatureId: input.expectedFeatureId } : {}),
      ...(input.expectedArtifactType !== undefined
        ? { expectedArtifactType: input.expectedArtifactType }
        : {}),
      requireExists: true
    });
    const stats = statSync(absolutePath);
    const actualSha256 = await computeFileSha256(absolutePath);
    if (actualSha256.toLowerCase() !== input.expectedSha256.toLowerCase()) {
      throw new ArtifactStoreError(
        "ART_HASH_MISMATCH",
        `Stored artifact SHA-256 mismatch at "${input.storageRef}": expected ${input.expectedSha256}, actual ${actualSha256}.`
      );
    }
    return {
      storageRef: input.storageRef,
      absolutePath,
      byteLength: stats.size,
      sha256: actualSha256
    };
  }

  /**
   * Resolves the authoritative default signed output path strictly inside this store's
   * `signed/<projectKey>/<featureId>/<sourceArtifactId>-signed.<format>` subtree (V3R-003).
   * Rejects symlinks, path escapes, and overwriting existing files by default.
   */
  public resolveSignedOutputPath(input: ResolveSignedOutputPathInput): string {
    const safeProject = sanitizeSlug(input.projectKey, "projectKey");
    const safeFeature = sanitizeSlug(input.featureId, "featureId");
    const safeArtifactId = sanitizeSlug(input.sourceArtifactId, "sourceArtifactId");
    const fileName = sanitizeFileName(`${safeArtifactId}-signed.${input.format}`);
    const targetPath = resolve(this.#rootDir, "signed", safeProject, safeFeature, fileName);

    assertNoSymlinkInChain(this.#rootDir, targetPath);

    // Check deepest existing ancestor via lstatSync() directly (never existsSync)
    // and ensure canonical realpath stays confined inside this.#rootDir.
    let probe = dirname(targetPath);
    while (true) {
      const probeInspection = inspectPathLstat(probe);
      if (probeInspection.status === "present") {
        if (probeInspection.stats.isSymbolicLink()) {
          throw new ArtifactStoreError(
            "ART_SYMLINK_FORBIDDEN",
            `Signed output parent "${probe}" is a symlink/reparse point (live or dangling).`
          );
        }
        const canonicalAncestor = realpathSync.native(probe);
        const ancestorRel = relative(this.#rootDir, canonicalAncestor);
        if (ancestorRel.startsWith("..") || isAbsolute(ancestorRel)) {
          throw new ArtifactStoreError(
            "ART_PATH_ESCAPE",
            `Signed output parent "${canonicalAncestor}" escapes artifact root "${this.#rootDir}".`
          );
        }
        break;
      }
      const parent = dirname(probe);
      if (parent === probe) {
        break;
      }
      probe = parent;
    }

    if (input.allowExisting !== true) {
      assertPathAbsentAndNotSymlink(targetPath, "Signed output path");
    } else {
      const targetCheck = inspectPathLstat(targetPath);
      if (targetCheck.status === "present" && targetCheck.stats.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `Signed output path "${targetPath}" is a symlink/reparse point (live or dangling).`
        );
      }
    }

    return targetPath;
  }

  public async verifyArtifactIntegrity(
    storageRef: string,
    expectedSha256: string
  ): Promise<VerifyArtifactIntegrityResult> {
    if (!SHA256_PATTERN.test(expectedSha256)) {
      return {
        valid: false,
        exists: false,
        actualSha256: null,
        actualByteLength: null,
        reason: "Expected SHA-256 is malformed."
      };
    }

    let targetPath: string;
    try {
      const { segments } = validateRelativeStorageRef(storageRef);
      targetPath = resolve(this.#rootDir, ...segments);
      assertNoSymlinkInChain(this.#rootDir, targetPath);
    } catch (error) {
      return {
        valid: false,
        exists: false,
        actualSha256: null,
        actualByteLength: null,
        reason: error instanceof Error ? error.message : "Invalid storage reference."
      };
    }

    let targetInspection;
    try {
      targetInspection = inspectPathLstat(targetPath);
    } catch (error) {
      return {
        valid: false,
        exists: false,
        actualSha256: null,
        actualByteLength: null,
        reason: error instanceof Error ? error.message : "Failed to inspect stored artifact."
      };
    }

    if (targetInspection.status === "missing") {
      return {
        valid: false,
        exists: false,
        actualSha256: null,
        actualByteLength: null,
        reason: `Stored artifact missing at "${storageRef}".`
      };
    }

    const lstat = targetInspection.stats;
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return {
        valid: false,
        exists: true,
        actualSha256: null,
        actualByteLength: null,
        reason: `Storage ref "${storageRef}" is not a regular non-symlink file.`
      };
    }

    const canonical = realpathSync.native(targetPath);
    const canonicalRel = relative(this.#rootDir, canonical);
    if (canonicalRel.startsWith("..") || isAbsolute(canonicalRel)) {
      return {
        valid: false,
        exists: true,
        actualSha256: null,
        actualByteLength: null,
        reason: `Storage ref "${storageRef}" resolved outside artifact store root.`
      };
    }

    const actualSha256 = await computeFileSha256(canonical);
    const matches = actualSha256.toLowerCase() === expectedSha256.toLowerCase();
    return {
      valid: matches,
      exists: true,
      actualSha256,
      actualByteLength: lstat.size,
      reason: matches
        ? "Stored artifact integrity verified (SHA-256 matches)."
        : `SHA-256 mismatch for "${storageRef}": expected ${expectedSha256}, actual ${actualSha256}.`
    };
  }

  /**
   * Safe retention cleanup scoped strictly to one `(projectKey, featureId, artifactType)` bucket.
   * NEVER deletes protected release-approved artifacts or files outside the bucket.
   */
  public applyRetentionPolicy(
    projectKey: string,
    featureId: string,
    artifactType: ProductArtifactType,
    policy: ArtifactRetentionPolicy
  ): ArtifactRetentionCleanupResult {
    const safeProject = sanitizeSlug(projectKey, "projectKey");
    const safeFeature = sanitizeSlug(featureId, "featureId");
    const bucketDir = resolve(this.#rootDir, safeProject, safeFeature, artifactType);
    assertNoSymlinkInChain(this.#rootDir, bucketDir);
    const bucketInspection = inspectPathLstat(bucketDir);
    if (bucketInspection.status === "missing") {
      return { scannedCount: 0, retainedCount: 0, prunedStorageRefs: [], protectedCount: 0 };
    }
    if (bucketInspection.stats.isSymbolicLink() || !bucketInspection.stats.isDirectory()) {
      throw new ArtifactStoreError(
        bucketInspection.stats.isSymbolicLink() ? "ART_SYMLINK_FORBIDDEN" : "ART_INVALID_INPUT",
        `Artifact retention bucket "${bucketDir}" must be a regular non-symlink directory.`
      );
    }

    const protectedRefs = policy.protectedStorageRefs ?? new Set<string>();
    const entries: { readonly ref: string; readonly absPath: string; readonly mtimeMs: number }[] = [];

    for (const hashDir of readdirSync(bucketDir, { withFileTypes: true })) {
      if (!hashDir.isDirectory()) {
        continue;
      }
      const subDir = resolve(bucketDir, hashDir.name);
      for (const file of readdirSync(subDir, { withFileTypes: true })) {
        if (!file.isFile() || file.name.startsWith(".tmp-")) {
          continue;
        }
        const absPath = resolve(subDir, file.name);
        const ref = `${safeProject}/${safeFeature}/${artifactType}/${hashDir.name}/${file.name}`;
        entries.push({ ref, absPath, mtimeMs: statSync(absPath).mtimeMs });
      }
    }

    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const maxRetained = Math.max(1, Math.floor(policy.maxInternalArtifactsPerGroup));
    const cutoffMs =
      policy.maxInternalAgeDays !== undefined && policy.maxInternalAgeDays > 0
        ? Date.now() - policy.maxInternalAgeDays * 86_400_000
        : null;

    let unprotectedKept = 0;
    let protectedCount = 0;
    const prunedStorageRefs: string[] = [];

    for (const entry of entries) {
      if (protectedRefs.has(entry.ref)) {
        protectedCount += 1;
        continue;
      }
      const exceedsCount = unprotectedKept >= maxRetained;
      const exceedsAge = cutoffMs !== null && entry.mtimeMs < cutoffMs;
      if (exceedsCount || exceedsAge) {
        rmSync(entry.absPath, { force: true });
        prunedStorageRefs.push(entry.ref);
      } else {
        unprotectedKept += 1;
      }
    }

    return {
      scannedCount: entries.length,
      retainedCount: protectedCount + unprotectedKept,
      prunedStorageRefs,
      protectedCount
    };
  }
}
