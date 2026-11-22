import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { UnityProjectMetadata } from "@game-factory/contracts";
import {
  inspectRelativePathInCanonicalRoot,
  toRepoRelativeUnityPath,
  validateUnityAssetRelativePath
} from "@game-factory/integration-unity";
import { AssetPipelineError } from "./errors.js";
import { computeSha256Hex } from "./validation.js";

const FORBIDDEN_UNITY_SERIALIZED_PATTERN = /\.(?:unity|prefab|meta)$/i;

function normalizeScopeKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

function projectUnityScopePattern(projectRelativePath: string | undefined, cleanRule: string): string {
  const cleanPrefix = (projectRelativePath ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (cleanPrefix.length === 0) {
    return cleanRule;
  }
  const lowerRule = cleanRule.toLowerCase();
  const lowerPrefix = `${cleanPrefix.toLowerCase()}/`;
  if (lowerRule.startsWith(lowerPrefix)) {
    return cleanRule;
  }
  if (
    lowerRule.startsWith("assets/") ||
    lowerRule.startsWith("packages/") ||
    lowerRule.startsWith("projectsettings/")
  ) {
    return `${cleanPrefix}/${cleanRule}`;
  }
  return cleanRule;
}

export function isPathWithinTaskScope(
  repoRelativePath: string,
  taskScope: readonly string[],
  projectRelativePath?: string
): boolean {
  if (taskScope.length === 0) {
    return false;
  }
  const target = normalizeScopeKey(repoRelativePath.replaceAll("\\", "/").replace(/^\.\//, ""));
  for (const rawRule of taskScope) {
    const clean = rawRule
      .trim()
      .replaceAll("\\", "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (clean.length === 0) {
      continue;
    }
    if (
      clean.startsWith("/") ||
      WINDOWS_DRIVE_PATTERN.test(clean) ||
      clean.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      continue;
    }
    const repoRule = projectUnityScopePattern(projectRelativePath, clean);
    if (repoRule.endsWith("/**")) {
      const prefix = normalizeScopeKey(repoRule.slice(0, -3));
      if (target === prefix || target.startsWith(`${prefix}/`)) {
        return true;
      }
      continue;
    }
    if (repoRule.endsWith("/*")) {
      const prefix = normalizeScopeKey(repoRule.slice(0, -2));
      if (target.startsWith(`${prefix}/`) && !target.slice(prefix.length + 1).includes("/")) {
        return true;
      }
      continue;
    }
    const exact = normalizeScopeKey(repoRule);
    if (target === exact || target.startsWith(`${exact}/`)) {
      return true;
    }
  }
  return false;
}

function checkCaseInsensitiveSiblingCollision(
  parentDirAbs: string,
  expectedFileName: string,
  assetId: string,
  targetPath: string
): void {
  if (!existsSync(parentDirAbs)) {
    return;
  }
  let entries: string[];
  try {
    entries = readdirSync(parentDirAbs);
  } catch {
    return;
  }
  const lowerExpected = expectedFileName.toLowerCase();
  for (const existing of entries) {
    if (existing.toLowerCase() === lowerExpected && existing !== expectedFileName) {
      throw new AssetPipelineError(
        "ASSET_COLLISION",
        "FAIL",
        `Case-insensitive filename collision for asset "${assetId}": target "${targetPath}" conflicts with existing file "${existing}" in "${parentDirAbs}".`,
        { details: { assetId, targetPath, collidingPaths: [targetPath, existing] } }
      );
    }
  }
}

function writeRawAssetAtomically(targetAbsPath: string, bytes: Uint8Array, expectedSha256: string): void {
  mkdirSync(dirname(targetAbsPath), { recursive: true });
  const tempPath = `${targetAbsPath}.${randomUUID()}.staging.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    const buf = Buffer.from(bytes);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    // Verify staged file bytes before atomic promotion into target destination.
    const verifiedHash = computeSha256Hex(readFileSync(tempPath));
    if (verifiedHash !== expectedSha256) {
      throw new AssetPipelineError(
        "ASSET_STAGING_FAILED",
        "FAIL",
        `Staged temporary file SHA-256 mismatch before promotion (expected "${expectedSha256}", actual "${verifiedHash}").`
      );
    }

    renameSync(tempPath, targetAbsPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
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

export interface StageRawAssetInput {
  readonly projectMetadata: UnityProjectMetadata;
  readonly assetId: string;
  readonly targetPath: string;
  readonly bytes: Uint8Array;
  readonly expectedSha256: string;
  readonly taskScope: readonly string[];
  readonly allowOverwriteExistingContent: boolean;
}

export interface StageRawAssetResult {
  readonly unityAssetPath: string;
  readonly repoRelativePath: string;
  readonly canonicalAbsolutePath: string;
  readonly action: "written" | "unchanged_identical";
  readonly verifiedSha256: string;
}

/**
 * Safely stages a verified raw asset (e.g. PNG/WAV/OGG/TTF) into the authorized Unity
 * project inside the worktree.
 *
 * Security invariants:
 * - Strictly refuses `.unity`, `.prefab`, and `.meta` direct writes (ADR-08).
 * - Enforces canonical worktree/Unity-project containment and symlink/junction checks.
 * - Enforces taskScope allowlist.
 * - Detects Windows case-insensitive filename collisions.
 * - Skips redundant writes when destination already contains identical SHA-256 bytes
 *   (preserving existing `.meta` files and GUIDs).
 * - Refuses overwriting different content unless `allowOverwriteExistingContent === true`.
 */
export function stageRawAssetIntoUnityProject(input: StageRawAssetInput): StageRawAssetResult {
  if (FORBIDDEN_UNITY_SERIALIZED_PATTERN.test(input.targetPath.trim())) {
    throw new AssetPipelineError(
      "ASSET_PATH_OUT_OF_SCOPE",
      "FAIL",
      `Refused direct staging to Unity serialized or metadata file "${input.targetPath}" (ADR-08).`,
      { details: { assetId: input.assetId, targetPath: input.targetPath } }
    );
  }

  let unityAssetPath: string;
  try {
    unityAssetPath = validateUnityAssetRelativePath(input.targetPath, { disallowMeta: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid Unity asset path";
    throw new AssetPipelineError("ASSET_PATH_OUT_OF_SCOPE", "FAIL", detail, {
      details: { assetId: input.assetId, targetPath: input.targetPath }
    });
  }

  const repoRelativePath = toRepoRelativeUnityPath(
    input.projectMetadata.projectRelativePath,
    unityAssetPath
  );
  if (
    !isPathWithinTaskScope(
      repoRelativePath,
      input.taskScope,
      input.projectMetadata.projectRelativePath
    )
  ) {
    throw new AssetPipelineError(
      "ASSET_PATH_OUT_OF_SCOPE",
      "FAIL",
      `Asset "${input.assetId}" target "${repoRelativePath}" is outside authorized task scope [${input.taskScope.join(", ")}].`,
      { details: { assetId: input.assetId, targetPath: repoRelativePath } }
    );
  }

  // Verify every existing parent segment inside the canonical Unity project is free of symlinks/escapes.
  const parentRel = dirname(unityAssetPath).replaceAll("\\", "/");
  const parentParts = parentRel.split("/");
  for (let i = 1; i <= parentParts.length; i += 1) {
    const prefix = parentParts.slice(0, i).join("/");
    const check = inspectRelativePathInCanonicalRoot(
      input.projectMetadata.canonicalProjectRoot,
      prefix
    );
    if (!check.safe) {
      throw new AssetPipelineError(
        "ASSET_PATH_OUT_OF_SCOPE",
        "FAIL",
        `Unsafe destination directory "${prefix}" for asset "${input.assetId}": ${check.reason ?? "symlink or escape"}`,
        { details: { assetId: input.assetId, targetPath: unityAssetPath } }
      );
    }
    if (check.exists && check.leafKind !== "directory") {
      throw new AssetPipelineError(
        "ASSET_STAGING_FAILED",
        "FAIL",
        `Destination parent "${prefix}" exists as a ${check.leafKind}, not a directory.`,
        { details: { assetId: input.assetId, targetPath: unityAssetPath } }
      );
    }
  }

  const destCheck = inspectRelativePathInCanonicalRoot(
    input.projectMetadata.canonicalProjectRoot,
    unityAssetPath
  );
  if (!destCheck.safe) {
    throw new AssetPipelineError(
      "ASSET_PATH_OUT_OF_SCOPE",
      "FAIL",
      `Unsafe destination path "${unityAssetPath}" for asset "${input.assetId}": ${destCheck.reason ?? "symlink or escape"}`,
      { details: { assetId: input.assetId, targetPath: unityAssetPath } }
    );
  }

  const targetAbsPath = resolve(input.projectMetadata.canonicalProjectRoot, unityAssetPath);
  checkCaseInsensitiveSiblingCollision(
    dirname(targetAbsPath),
    basename(targetAbsPath),
    input.assetId,
    unityAssetPath
  );

  if (destCheck.exists) {
    if (destCheck.leafKind !== "file" || destCheck.canonicalPath === null) {
      throw new AssetPipelineError(
        "ASSET_COLLISION",
        "FAIL",
        `Destination "${unityAssetPath}" exists on disk as a ${destCheck.leafKind}, not a regular file.`,
        { details: { assetId: input.assetId, targetPath: unityAssetPath } }
      );
    }

    const existingHash = computeSha256Hex(readFileSync(destCheck.canonicalPath));
    if (existingHash === input.expectedSha256) {
      return {
        unityAssetPath,
        repoRelativePath,
        canonicalAbsolutePath: destCheck.canonicalPath,
        action: "unchanged_identical",
        verifiedSha256: existingHash
      };
    }

    if (!input.allowOverwriteExistingContent) {
      throw new AssetPipelineError(
        "ASSET_COLLISION",
        "BLOCKED",
        `Destination "${unityAssetPath}" already exists with different content (existing=${existingHash}, incoming=${input.expectedSha256}); refusing silent overwrite.`,
        {
          details: {
            assetId: input.assetId,
            targetPath: unityAssetPath,
            expectedSha256: existingHash,
            actualSha256: input.expectedSha256
          }
        }
      );
    }
  }

  writeRawAssetAtomically(targetAbsPath, input.bytes, input.expectedSha256);

  const postCheck = inspectRelativePathInCanonicalRoot(
    input.projectMetadata.canonicalProjectRoot,
    unityAssetPath
  );
  if (!postCheck.safe || !postCheck.exists || postCheck.leafKind !== "file" || postCheck.canonicalPath === null) {
    throw new AssetPipelineError(
      "ASSET_STAGING_FAILED",
      "FAIL",
      `Post-staging verification failed for "${unityAssetPath}".`,
      { details: { assetId: input.assetId, targetPath: unityAssetPath } }
    );
  }

  const verifiedSha256 = computeSha256Hex(readFileSync(postCheck.canonicalPath));
  if (verifiedSha256 !== input.expectedSha256) {
    throw new AssetPipelineError(
      "ASSET_HASH_MISMATCH",
      "FAIL",
      `Post-staging SHA-256 verification failed for "${unityAssetPath}" (expected "${input.expectedSha256}", actual "${verifiedSha256}").`,
      {
        details: {
          assetId: input.assetId,
          targetPath: unityAssetPath,
          expectedSha256: input.expectedSha256,
          actualSha256: verifiedSha256
        }
      }
    );
  }

  return {
    unityAssetPath,
    repoRelativePath,
    canonicalAbsolutePath: postCheck.canonicalPath,
    action: "written",
    verifiedSha256
  };
}
