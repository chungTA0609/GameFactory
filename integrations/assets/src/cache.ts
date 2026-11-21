import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync
} from "node:fs";
import { dirname, resolve } from "node:path";
import { AssetPipelineError } from "./errors.js";
import type {
  AssetCacheBlobMetadata,
  AssetCacheConfig,
  AssetImportContextKeyInput,
  AssetImportContextRecord
} from "./types.js";
import { computeSha256Hex, DEFAULT_MAX_ASSET_BYTES } from "./validation.js";

const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_LOCK_AGE_MS = 120_000;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => a.localeCompare(b));
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * Computes a deterministic SHA-256 key combining raw asset bytes hash with manifest revision,
 * target path, Unity import_config, Unity Editor version, dependency hashes, and generation params.
 * Identical raw bytes with different Unity import settings NEVER share an import-context key.
 */
export function computeAssetImportContextHash(input: AssetImportContextKeyInput): string {
  const payload = canonicalJson({
    schemaVersion: "1.0",
    rawContentSha256: input.rawContentSha256.toLowerCase(),
    specRevision: input.specRevision,
    targetPath: input.targetPath.replaceAll("\\", "/"),
    unityEditorVersion: input.unityEditorVersion,
    importConfig: input.importConfig,
    dependencyHashes: input.dependencyHashes,
    generationParams: input.generationParams ?? null
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function writeFileAtomically(targetPath: string, data: Uint8Array | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    let offset = 0;
    while (offset < buf.length) {
      const written = writeSync(fd, buf, offset, buf.length - offset);
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error during rollback.
      }
    }
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

export type BlobCacheLookupResult =
  | {
      readonly status: "hit";
      readonly bytes: Uint8Array;
      readonly metadata: AssetCacheBlobMetadata;
    }
  | {
      readonly status: "miss";
    }
  | {
      readonly status: "corrupt";
      readonly reason: string;
    };

/**
 * Local content-addressed asset cache keyed by verified SHA-256 content hash for raw bytes
 * and by full import-context hash for derived Unity import metadata.
 *
 * Safety invariants:
 * - Atomic `.tmp` + fsync + rename promotion prevents partial downloads from entering cache.
 * - Re-hashes cached bytes on every lookup to detect disk corruption.
 * - Uses narrow per-key lockfiles (`O_CREAT | O_EXCL`) to serialize concurrent population
 *   without interfering with PostgreSQL worktree/Unity leases.
 * - Never touches or replaces Unity's persistent `Library/` cache.
 */
export class ContentAddressedAssetCache {
  readonly #cacheRoot: string;
  readonly #lockTimeoutMs: number;
  readonly #staleLockAgeMs: number;
  readonly #maxEntryBytes: number;

  public constructor(config: AssetCacheConfig) {
    if (config.cacheRoot.trim().length === 0) {
      throw new AssetPipelineError(
        "ASSET_CONFIG_INVALID",
        "BLOCKED",
        "AssetCacheConfig.cacheRoot must be a non-empty directory path."
      );
    }
    this.#cacheRoot = resolve(config.cacheRoot);
    this.#lockTimeoutMs = config.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.#staleLockAgeMs = config.staleLockAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS;
    this.#maxEntryBytes = config.maxEntryBytes ?? DEFAULT_MAX_ASSET_BYTES;
  }

  public get cacheRoot(): string {
    return this.#cacheRoot;
  }

  #assertValidSha256(hash: string): string {
    const normalized = hash.trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(normalized)) {
      throw new AssetPipelineError(
        "ASSET_HASH_MISMATCH",
        "FAIL",
        `Invalid SHA-256 cache key "${hash}".`
      );
    }
    return normalized;
  }

  #blobPath(sha256: string): string {
    return resolve(this.#cacheRoot, "blobs", sha256.slice(0, 2), `${sha256}.bin`);
  }

  #blobMetaPath(sha256: string): string {
    return resolve(this.#cacheRoot, "blobs", sha256.slice(0, 2), `${sha256}.meta.json`);
  }

  #contextPath(contextHash: string): string {
    return resolve(this.#cacheRoot, "contexts", contextHash.slice(0, 2), `${contextHash}.json`);
  }

  #lockPath(key: string): string {
    return resolve(this.#cacheRoot, "locks", `${key}.lock`);
  }

  async #withKeyLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const lockFile = this.#lockPath(key);
    mkdirSync(dirname(lockFile), { recursive: true });
    const deadline = Date.now() + this.#lockTimeoutMs;

    let acquired = false;
    while (!acquired) {
      try {
        const fd = openSync(
          lockFile,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
          0o600
        );
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, createdAtUtc: new Date().toISOString() }));
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code !== "EEXIST") {
          throw error;
        }

        // Check for stale crashed lockfile before timing out.
        try {
          const st = statSync(lockFile);
          if (Date.now() - st.mtimeMs > this.#staleLockAgeMs) {
            rmSync(lockFile, { force: true });
            continue;
          }
        } catch {
          // Lock vanished concurrently; retry immediately.
          continue;
        }

        if (Date.now() >= deadline) {
          throw new AssetPipelineError(
            "ASSET_CACHE_LOCK_TIMEOUT",
            "BLOCKED",
            `Timed out waiting for asset cache lock "${key}" after ${this.#lockTimeoutMs}ms.`
          );
        }
        await sleepMs(25);
      }
    }

    try {
      return await fn();
    } finally {
      try {
        rmSync(lockFile, { force: true });
      } catch {
        // Ignore cleanup failure on released lockfile.
      }
    }
  }

  public getVerifiedBlob(expectedSha256: string): BlobCacheLookupResult {
    const sha256 = this.#assertValidSha256(expectedSha256);
    const blobFile = this.#blobPath(sha256);
    const metaFile = this.#blobMetaPath(sha256);

    if (!existsSync(blobFile) && !existsSync(metaFile)) {
      return { status: "miss" };
    }

    if (!existsSync(blobFile) || !existsSync(metaFile)) {
      this.#evictCorruptBlob(sha256);
      return {
        status: "corrupt",
        reason: `Incomplete cache entry for "${sha256}" (blob or metadata missing); evicted safely.`
      };
    }

    try {
      const blobStat = lstatSync(blobFile);
      const metaStat = lstatSync(metaFile);
      if (blobStat.isSymbolicLink() || !blobStat.isFile() || metaStat.isSymbolicLink() || !metaStat.isFile()) {
        this.#evictCorruptBlob(sha256);
        return {
          status: "corrupt",
          reason: `Cache entry "${sha256}" is a symlink or non-regular file; evicted safely.`
        };
      }
      if (blobStat.size > this.#maxEntryBytes) {
        this.#evictCorruptBlob(sha256);
        return {
          status: "corrupt",
          reason: `Cached blob "${sha256}" exceeds maxEntryBytes (${this.#maxEntryBytes}); evicted safely.`
        };
      }

      const bytes = readFileSync(blobFile);
      const actualHash = computeSha256Hex(bytes);
      if (actualHash !== sha256) {
        this.#evictCorruptBlob(sha256);
        return {
          status: "corrupt",
          reason: `Cached blob hash mismatch for "${sha256}" (actual "${actualHash}"); evicted safely.`
        };
      }

      const parsedMeta = JSON.parse(readFileSync(metaFile, "utf8")) as Partial<AssetCacheBlobMetadata>;
      if (
        parsedMeta.schemaVersion !== "1.0" ||
        parsedMeta.contentSha256 !== sha256 ||
        parsedMeta.byteLength !== bytes.byteLength ||
        typeof parsedMeta.provenance !== "string" ||
        typeof parsedMeta.declaredLicense !== "string"
      ) {
        this.#evictCorruptBlob(sha256);
        return {
          status: "corrupt",
          reason: `Cached metadata for "${sha256}" is malformed or inconsistent; evicted safely.`
        };
      }

      return {
        status: "hit",
        bytes,
        metadata: parsedMeta as AssetCacheBlobMetadata
      };
    } catch (error) {
      this.#evictCorruptBlob(sha256);
      const detail = error instanceof Error ? error.message : "read error";
      return {
        status: "corrupt",
        reason: `Failed reading cache entry "${sha256}": ${detail}; evicted safely.`
      };
    }
  }

  public async putVerifiedBlob(input: {
    readonly bytes: Uint8Array;
    readonly metadata: Omit<AssetCacheBlobMetadata, "schemaVersion" | "contentSha256" | "byteLength" | "storedAtUtc">;
  }): Promise<{
    readonly contentSha256: string;
    readonly deduplicated: boolean;
    readonly metadata: AssetCacheBlobMetadata;
  }> {
    if (input.bytes.byteLength > this.#maxEntryBytes) {
      throw new AssetPipelineError(
        "ASSET_SIZE_EXCEEDED",
        "FAIL",
        `Cannot cache asset (${input.bytes.byteLength} bytes > maxEntryBytes ${this.#maxEntryBytes}).`
      );
    }

    const sha256 = computeSha256Hex(input.bytes);
    return this.#withKeyLock(`blob-${sha256}`, () => {
      const existing = this.getVerifiedBlob(sha256);
      if (existing.status === "hit") {
        // Deduplicate: identical verified bytes are already stored; avoid redundant writes.
        return {
          contentSha256: sha256,
          deduplicated: true,
          metadata: existing.metadata
        };
      }

      const fullMeta: AssetCacheBlobMetadata = {
        schemaVersion: "1.0",
        contentSha256: sha256,
        byteLength: input.bytes.byteLength,
        detectedContentKind: input.metadata.detectedContentKind,
        sourceKind: input.metadata.sourceKind,
        sourceReference: input.metadata.sourceReference,
        provider: input.metadata.provider,
        provenance: input.metadata.provenance,
        declaredLicense: input.metadata.declaredLicense,
        storedAtUtc: new Date().toISOString()
      };

      writeFileAtomically(this.#blobPath(sha256), input.bytes);
      writeFileAtomically(this.#blobMetaPath(sha256), `${JSON.stringify(fullMeta, null, 2)}\n`);

      return {
        contentSha256: sha256,
        deduplicated: false,
        metadata: fullMeta
      };
    });
  }

  public getImportContextRecord(contextHash: string): AssetImportContextRecord | null {
    const key = this.#assertValidSha256(contextHash);
    const filePath = this.#contextPath(key);
    if (!existsSync(filePath)) {
      return null;
    }
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        rmSync(filePath, { force: true });
        return null;
      }
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AssetImportContextRecord>;
      if (
        parsed.schemaVersion !== "1.0" ||
        parsed.contextHash !== key ||
        typeof parsed.rawContentSha256 !== "string" ||
        !SHA256_HEX_PATTERN.test(parsed.rawContentSha256)
      ) {
        rmSync(filePath, { force: true });
        return null;
      }
      return parsed as AssetImportContextRecord;
    } catch {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Ignore corrupt context cleanup error.
      }
      return null;
    }
  }

  public async recordImportContext(record: AssetImportContextRecord): Promise<void> {
    const key = this.#assertValidSha256(record.contextHash);
    await this.#withKeyLock(`ctx-${key}`, () => {
      writeFileAtomically(this.#contextPath(key), `${JSON.stringify(record, null, 2)}\n`);
    });
  }

  #evictCorruptBlob(sha256: string): void {
    try {
      rmSync(this.#blobPath(sha256), { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    try {
      rmSync(this.#blobMetaPath(sha256), { force: true });
    } catch {
      // Ignore cleanup failure.
    }
  }
}
