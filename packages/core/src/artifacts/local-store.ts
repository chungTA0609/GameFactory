import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { ArtifactStoreError } from "./errors.js";
import {
  PRODUCT_ARTIFACT_TYPES,
  type ArtifactRetentionCleanupResult,
  type ArtifactRetentionPolicy,
  type ArtifactStoragePort,
  type ProductArtifactType,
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
  const rel = relative(rootDir, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ArtifactStoreError(
      "ART_PATH_ESCAPE",
      `Target path "${targetPath}" escapes artifact storage root "${rootDir}".`
    );
  }
  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0);
  let cursor = rootDir;
  for (const seg of segments) {
    cursor = resolve(cursor, seg);
    if (existsSync(cursor)) {
      const lstat = lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        throw new ArtifactStoreError(
          "ART_SYMLINK_FORBIDDEN",
          `Symlink/reparse point encountered at "${cursor}"; refusing artifact store operation.`
        );
      }
    }
  }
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
    mkdirSync(resolved, { recursive: true });
    this.#rootDir = realpathSync.native(resolved);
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

    if (!existsSync(sourcePath)) {
      throw new ArtifactStoreError(
        "ART_SOURCE_MISSING",
        `Source artifact file not found: "${sourcePath}".`
      );
    }
    const srcLstat = lstatSync(sourcePath);
    if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) {
      throw new ArtifactStoreError(
        "ART_SYMLINK_FORBIDDEN",
        `Source artifact "${sourcePath}" must be a regular non-symlink file.`
      );
    }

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
    mkdirSync(dirname(destPath), { recursive: true });

    if (existsSync(destPath)) {
      const existingSha = await computeFileSha256(destPath);
      if (existingSha === sha256) {
        const existingStats = statSync(destPath);
        return {
          storageBackend: "local_fs",
          storageRef,
          absolutePath: destPath,
          fileName,
          byteLength: existingStats.size,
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
      copyFileSync(sourcePath, tempPath);
      const writtenSha = await computeFileSha256(tempPath);
      if (writtenSha !== sha256) {
        throw new ArtifactStoreError(
          "ART_HASH_MISMATCH",
          `Post-copy SHA-256 verification failed for "${storageRef}".`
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

    const finalStats = statSync(destPath);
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

    const normalizedRef = storageRef.replaceAll("\\", "/").replace(/^\/+/, "");
    const targetPath = resolve(this.#rootDir, normalizedRef);
    try {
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

    if (!existsSync(targetPath)) {
      return {
        valid: false,
        exists: false,
        actualSha256: null,
        actualByteLength: null,
        reason: `Stored artifact missing at "${storageRef}".`
      };
    }

    const stats = statSync(targetPath);
    if (!stats.isFile()) {
      return {
        valid: false,
        exists: true,
        actualSha256: null,
        actualByteLength: null,
        reason: `Storage ref "${storageRef}" is not a regular file.`
      };
    }

    const actualSha256 = await computeFileSha256(targetPath);
    const matches = actualSha256.toLowerCase() === expectedSha256.toLowerCase();
    return {
      valid: matches,
      exists: true,
      actualSha256,
      actualByteLength: stats.size,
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
    if (!existsSync(bucketDir)) {
      return { scannedCount: 0, retainedCount: 0, prunedStorageRefs: [], protectedCount: 0 };
    }
    assertNoSymlinkInChain(this.#rootDir, bucketDir);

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
