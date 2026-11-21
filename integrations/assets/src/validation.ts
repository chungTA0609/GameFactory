import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { AssetManifestItem, AssetType } from "@game-factory/contracts";
import { AssetPipelineError } from "./errors.js";
import type { AssetLicensePolicy, AssetLicenseVerificationResult } from "./types.js";

export const DEFAULT_MAX_ASSET_BYTES = 50 * 1024 * 1024; // 50 MiB
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

const ARCHIVE_EXTENSIONS = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".unitypackage"
]);

const FORBIDDEN_EXECUTABLE_OR_SCRIPT_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".sh",
  ".bash",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".py",
  ".rb",
  ".php",
  ".vbs",
  ".msi",
  ".com",
  ".scr",
  ".jar",
  ".unity",
  ".prefab",
  ".meta"
]);

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function startsWithBytes(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) {
    return false;
  }
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) {
      return false;
    }
  }
  return true;
}

function startsWithAscii(bytes: Uint8Array, text: string, offset = 0): boolean {
  if (bytes.length < offset + text.length) {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function isLikelyUtf8Text(bytes: Uint8Array, sampleSize = 4096): boolean {
  const len = Math.min(bytes.length, sampleSize);
  if (len === 0) {
    return false;
  }
  let controlBytes = 0;
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i]!;
    if (b === 0) {
      return false;
    }
    if (b < 0x09 || (b > 0x0d && b < 0x20)) {
      controlBytes += 1;
    }
  }
  return controlBytes / len < 0.02;
}

export interface DetectedAssetContent {
  readonly kind: string;
  readonly family: "image" | "audio" | "font" | "model" | "material_text" | "archive" | "executable" | "unknown";
}

/**
 * Inspects actual file bytes (magic numbers + structural signatures) so a filename
 * extension alone is NEVER treated as authoritative content verification.
 */
export function detectAssetContentKind(bytes: Uint8Array, filePath: string): DetectedAssetContent {
  const ext = extname(filePath).toLowerCase();

  // Always block executables / native binaries regardless of extension.
  if (
    startsWithBytes(bytes, [0x4d, 0x5a]) || // PE/MZ
    startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce]) || // Mach-O 32
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf]) || // Mach-O 64
    startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe]) || // Mach-O LE 64
    startsWithBytes(bytes, [0xca, 0xfe, 0xba, 0xbe]) // Mach-O universal / Java class
  ) {
    return { kind: "native_executable", family: "executable" };
  }

  // Detect archives explicitly (P0-03 ASSET_MANIFEST.json has no archive-extraction source contract).
  if (
    startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) || // ZIP
    startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06]) || // empty ZIP
    startsWithBytes(bytes, [0x1f, 0x8b]) || // GZIP
    startsWithBytes(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) || // 7z
    startsWithBytes(bytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) || // RAR
    startsWithAscii(bytes, "ustar", 257) || // TAR
    ARCHIVE_EXTENSIONS.has(ext)
  ) {
    return { kind: "archive", family: "archive" };
  }

  // Images
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: "image/png", family: "image" };
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return { kind: "image/jpeg", family: "image" };
  }
  if (startsWithAscii(bytes, "RIFF", 0) && startsWithAscii(bytes, "WEBP", 8)) {
    return { kind: "image/webp", family: "image" };
  }
  if (startsWithAscii(bytes, "GIF87a") || startsWithAscii(bytes, "GIF89a")) {
    return { kind: "image/gif", family: "image" };
  }
  if (startsWithBytes(bytes, [0x42, 0x4d])) {
    return { kind: "image/bmp", family: "image" };
  }
  if (startsWithAscii(bytes, "8BPS")) {
    return { kind: "image/psd", family: "image" };
  }
  if (startsWithBytes(bytes, [0x76, 0x2f, 0x31, 0x01])) {
    return { kind: "image/exr", family: "image" };
  }
  if (ext === ".tga" && bytes.length >= 18) {
    // TGA header imageType byte (offset 2) must be valid TGA image type (1,2,3,9,10,11).
    const imageType = bytes[2]!;
    if (
      imageType === 1 ||
      imageType === 2 ||
      imageType === 3 ||
      imageType === 9 ||
      imageType === 10 ||
      imageType === 11
    ) {
      return { kind: "image/tga", family: "image" };
    }
  }
  if (ext === ".svg" && isLikelyUtf8Text(bytes)) {
    const head = Buffer.from(bytes.subarray(0, 512)).toString("utf8");
    if (/<svg[\s>]/i.test(head) && !/<script[\s>]/i.test(head)) {
      return { kind: "image/svg+xml", family: "image" };
    }
  }

  // Audio
  if (startsWithAscii(bytes, "RIFF", 0) && startsWithAscii(bytes, "WAVE", 8)) {
    return { kind: "audio/wav", family: "audio" };
  }
  if (startsWithAscii(bytes, "OggS")) {
    return { kind: "audio/ogg", family: "audio" };
  }
  if (startsWithAscii(bytes, "fLaC")) {
    return { kind: "audio/flac", family: "audio" };
  }
  if (
    startsWithAscii(bytes, "ID3") ||
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  ) {
    return { kind: "audio/mpeg", family: "audio" };
  }
  if (startsWithAscii(bytes, "FORM", 0) && startsWithAscii(bytes, "AIFF", 8)) {
    return { kind: "audio/aiff", family: "audio" };
  }

  // Fonts
  if (
    startsWithBytes(bytes, [0x00, 0x01, 0x00, 0x00]) ||
    startsWithAscii(bytes, "true") ||
    startsWithAscii(bytes, "typ1")
  ) {
    return { kind: "font/ttf", family: "font" };
  }
  if (startsWithAscii(bytes, "OTTO")) {
    return { kind: "font/otf", family: "font" };
  }
  if (startsWithAscii(bytes, "wOFF")) {
    return { kind: "font/woff", family: "font" };
  }
  if (startsWithAscii(bytes, "wOF2")) {
    return { kind: "font/woff2", family: "font" };
  }

  // 3D Models
  if (startsWithAscii(bytes, "glTF")) {
    return { kind: "model/gltf-binary", family: "model" };
  }
  if (startsWithAscii(bytes, "Kaydara FBX Binary")) {
    return { kind: "model/fbx-binary", family: "model" };
  }
  if ((ext === ".obj" || ext === ".gltf" || ext === ".fbx") && isLikelyUtf8Text(bytes)) {
    const head = Buffer.from(bytes.subarray(0, 1024)).toString("utf8");
    if (ext === ".obj" && /(?:^|\n)\s*(?:v|vn|vt|f|o|g|mtllib|#)\s/m.test(head)) {
      return { kind: "model/obj", family: "model" };
    }
    if (ext === ".gltf" && head.trimStart().startsWith("{")) {
      return { kind: "model/gltf+json", family: "model" };
    }
    if (ext === ".fbx" && /FBXHeaderExtension|;\s*FBX/i.test(head)) {
      return { kind: "model/fbx-ascii", family: "model" };
    }
  }

  // Material source text files (e.g. .shader, .cginc, .hlsl, .mtl, .json)
  if (
    (ext === ".shader" || ext === ".hlsl" || ext === ".cginc" || ext === ".mtl" || ext === ".json") &&
    isLikelyUtf8Text(bytes)
  ) {
    return { kind: `text/material-${ext.slice(1)}`, family: "material_text" };
  }

  return { kind: "unknown", family: "unknown" };
}

function isFamilyAllowedForAssetType(
  assetType: AssetType,
  family: DetectedAssetContent["family"]
): boolean {
  switch (assetType) {
    case "sprite":
    case "texture":
    case "ui":
      return family === "image";
    case "audio":
      return family === "audio";
    case "font":
      return family === "font";
    case "model":
      return family === "model";
    case "material_source":
      return family === "image" || family === "material_text";
  }
}

export function validateAssetBytesAndHash(input: {
  readonly asset: AssetManifestItem;
  readonly bytes: Uint8Array;
  readonly maxAssetBytes?: number;
}): {
  readonly sha256: string;
  readonly byteLength: number;
  readonly detectedContentKind: string;
} {
  const maxBytes = input.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES;
  const targetExt = extname(input.asset.target_path).toLowerCase();

  if (FORBIDDEN_EXECUTABLE_OR_SCRIPT_EXTENSIONS.has(targetExt)) {
    throw new AssetPipelineError(
      "ASSET_CONTENT_INVALID",
      "FAIL",
      `Asset "${input.asset.id}" targets forbidden file extension "${targetExt}" ("${input.asset.target_path}").`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  if (ARCHIVE_EXTENSIONS.has(targetExt)) {
    throw new AssetPipelineError(
      "ASSET_ARCHIVE_UNSUPPORTED",
      "BLOCKED",
      `Asset "${input.asset.id}" targets archive extension "${targetExt}"; P0-03 ASSET_MANIFEST.json does not define an approved archive extraction source contract.`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  if (input.bytes.byteLength === 0) {
    throw new AssetPipelineError(
      "ASSET_CONTENT_INVALID",
      "FAIL",
      `Asset "${input.asset.id}" raw content is empty (0 bytes).`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  if (input.bytes.byteLength > maxBytes) {
    throw new AssetPipelineError(
      "ASSET_SIZE_EXCEEDED",
      "FAIL",
      `Asset "${input.asset.id}" size (${input.bytes.byteLength} bytes) exceeds configured limit (${maxBytes} bytes).`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  const detected = detectAssetContentKind(input.bytes, input.asset.target_path);
  if (detected.family === "archive") {
    throw new AssetPipelineError(
      "ASSET_ARCHIVE_UNSUPPORTED",
      "BLOCKED",
      `Asset "${input.asset.id}" contains archive bytes (${detected.kind}); archive extraction is unsupported under the approved manifest contract.`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  if (detected.family === "executable") {
    throw new AssetPipelineError(
      "ASSET_CONTENT_INVALID",
      "FAIL",
      `Asset "${input.asset.id}" contains forbidden native executable bytes (${detected.kind}).`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  if (!isFamilyAllowedForAssetType(input.asset.type, detected.family)) {
    throw new AssetPipelineError(
      "ASSET_CONTENT_INVALID",
      "FAIL",
      `Asset "${input.asset.id}" declared type "${input.asset.type}" does not match verified byte signature "${detected.kind}" (family=${detected.family}). Filename extensions alone are insufficient.`,
      { details: { assetId: input.asset.id, targetPath: input.asset.target_path } }
    );
  }

  const sha256 = computeSha256Hex(input.bytes);
  if (input.asset.content_hash !== undefined) {
    const expected = input.asset.content_hash.trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(expected) || sha256 !== expected) {
      throw new AssetPipelineError(
        "ASSET_HASH_MISMATCH",
        "FAIL",
        `Asset "${input.asset.id}" SHA-256 mismatch: manifest expects "${expected}", acquired bytes hashed to "${sha256}".`,
        {
          details: {
            assetId: input.asset.id,
            targetPath: input.asset.target_path,
            expectedSha256: expected,
            actualSha256: sha256
          }
        }
      );
    }
  }

  return {
    sha256,
    byteLength: input.bytes.byteLength,
    detectedContentKind: detected.kind
  };
}

/**
 * Evaluates declared license & provenance metadata truthfully.
 * Never fabricates licensing proof: without an explicit operator policy approving the
 * license string, records `declared_unverified` with `reviewRequired: true`.
 */
export function evaluateAssetLicenseAndProvenance(
  asset: AssetManifestItem,
  policy?: AssetLicensePolicy
): AssetLicenseVerificationResult {
  const provenance = asset.source.provenance.trim();
  const license = asset.source.license.trim();

  if (provenance.length === 0 || license.length === 0) {
    throw new AssetPipelineError(
      "ASSET_LICENSE_METADATA_MISSING",
      "FAIL",
      `Asset "${asset.id}" is missing required source.provenance or source.license metadata.`,
      { details: { assetId: asset.id, targetPath: asset.target_path } }
    );
  }

  const lowerLicense = license.toLowerCase();
  if (policy?.deniedLicenses?.some((d) => d.trim().toLowerCase() === lowerLicense)) {
    throw new AssetPipelineError(
      "ASSET_LICENSE_METADATA_MISSING",
      "BLOCKED",
      `Asset "${asset.id}" declares denied license "${license}".`,
      { details: { assetId: asset.id, targetPath: asset.target_path } }
    );
  }

  if (policy?.approvedLicenses?.some((a) => a.trim().toLowerCase() === lowerLicense)) {
    return {
      state: "verified_by_policy",
      declaredLicense: license,
      verified: true,
      reviewRequired: false,
      note: `Declared license "${license}" matched operator-configured approvedLicenses policy (legal compliance remains the operator's responsibility).`
    };
  }

  return {
    state: "declared_unverified",
    declaredLicense: license,
    verified: false,
    reviewRequired: true,
    note: `Declared license "${license}" recorded from manifest provenance "${provenance}" without automated legal verification; human licensing verification is still required.`
  };
}

/**
 * Detects duplicate asset IDs and case-insensitive target path collisions across the
 * manifest (protecting Windows NTFS case-insensitive filesystems deterministically).
 */
export function detectManifestTargetCollisions(assets: readonly AssetManifestItem[]): void {
  const seenIds = new Set<string>();
  const targetByCaseFold = new Map<string, AssetManifestItem>();

  for (const asset of assets) {
    if (seenIds.has(asset.id)) {
      throw new AssetPipelineError(
        "ASSET_COLLISION",
        "FAIL",
        `Duplicate manifest asset ID "${asset.id}".`,
        { details: { assetId: asset.id, targetPath: asset.target_path } }
      );
    }
    seenIds.add(asset.id);

    const foldedTarget = asset.target_path.replaceAll("\\", "/").toLowerCase();
    const existing = targetByCaseFold.get(foldedTarget);
    if (existing !== undefined) {
      throw new AssetPipelineError(
        "ASSET_COLLISION",
        "FAIL",
        `Target path collision (case-insensitive Windows-safe check): assets "${existing.id}" ("${existing.target_path}") and "${asset.id}" ("${asset.target_path}") resolve to the same destination path.`,
        {
          details: {
            assetId: asset.id,
            targetPath: asset.target_path,
            collidingPaths: [existing.target_path, asset.target_path]
          }
        }
      );
    }
    targetByCaseFold.set(foldedTarget, asset);
  }
}
