import { closeSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { inspectPkcs7SignatureBlock } from "./cert-verify.js";
import type { VerifiedSignerCertificateInfo } from "./types.js";

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;

const ZIP64_EXTRA_HEADER_ID = 0x0001;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

const DEFAULT_MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_MAX_ENTRIES = 100_000;
const DEFAULT_MAX_SINGLE_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GiB
const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_MAX_SIGNATURE_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MAX_COMPRESSION_RATIO = 200;
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 1024 * 1024; // 1 MiB
const STREAM_CHUNK_BYTES = 256 * 1024;

// Precomputed IEEE 802.3 CRC-32 lookup table (ZIP standard).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, buf: Buffer): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function computeCrc32(buf: Buffer): number {
  return crc32Update(0, buf);
}

export interface ZipArchiveSecurityLimits {
  readonly maxArchiveBytes?: number;
  readonly maxEntries?: number;
  readonly maxSingleUncompressedBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  readonly maxSignatureEntryBytes?: number;
  readonly maxCompressionRatio?: number;
}

export interface ParsedZipEntry {
  readonly name: string;
  readonly nameBytes: Buffer;
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly flags: number;
  readonly compressionMethod: number;
  readonly modTime: number;
  readonly modDate: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly internalAttrs: number;
  readonly externalAttrs: number;
  readonly localHeaderOffset: number;
  readonly dataOffset: number;
  readonly dataEndOffset: number;
  readonly localExtraField: Buffer;
  readonly centralExtraField: Buffer;
  readonly commentBytes: Buffer;
}

export interface AabSignatureSetInfo {
  readonly baseName: string;
  readonly sfEntryName: string;
  readonly blockEntryName: string;
  readonly blockAlgorithm: "RSA" | "DSA" | "EC";
  readonly signers: readonly VerifiedSignerCertificateInfo[];
}

export interface AabArchiveInspection {
  readonly archivePath: string;
  readonly archiveSizeBytes: number;
  readonly entryCount: number;
  readonly totalUncompressedBytes: number;
  readonly hasManifest: boolean;
  readonly manifestEntryName: string | null;
  readonly signatureSets: readonly AabSignatureSetInfo[];
  readonly customSigEntries: readonly string[];
  readonly allSignatureEntryNames: readonly string[];
  readonly entries: readonly ParsedZipEntry[];
}

export class ArchiveSecurityError extends Error {
  public readonly code:
    | "REL_ARCHIVE_CORRUPT_OR_UNSAFE"
    | "REL_UNEXPECTED_SIGNATURE_FORMAT"
    | "REL_ARCHIVE_MULTIPLE_SIGNATURES";

  public constructor(
    code:
      | "REL_ARCHIVE_CORRUPT_OR_UNSAFE"
      | "REL_UNEXPECTED_SIGNATURE_FORMAT"
      | "REL_ARCHIVE_MULTIPLE_SIGNATURES",
    message: string
  ) {
    super(message);
    this.name = "ArchiveSecurityError";
    this.code = code;
  }
}

function readExact(fd: number, offset: number, length: number): Buffer {
  if (length < 0 || offset < 0) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Invalid archive read range (offset=${offset}, length=${length}).`
    );
  }
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead <= 0) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Unexpected EOF while reading archive at offset ${offset + totalRead}.`
      );
    }
    totalRead += bytesRead;
  }
  return buf;
}

function writeAll(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.length) {
    const n = writeSync(fd, buf, written, buf.length - written);
    if (n <= 0) {
      throw new ArchiveSecurityError("REL_ARCHIVE_CORRUPT_OR_UNSAFE", "Failed to write sanitized archive.");
    }
    written += n;
  }
}

function bigIntToSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP64 field "${label}" exceeds safe integer bounds.`
    );
  }
  return Number(value);
}

function parseZip64ExtraField(
  extra: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean,
  needOffset: boolean,
  needDisk: boolean
): {
  readonly uncompressedSize?: number;
  readonly compressedSize?: number;
  readonly localHeaderOffset?: number;
  readonly diskNumberStart?: number;
} | null {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    if (cursor + 4 + dataSize > extra.length) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        "Truncated ZIP extra field block."
      );
    }
    if (headerId === ZIP64_EXTRA_HEADER_ID) {
      const payload = extra.subarray(cursor + 4, cursor + 4 + dataSize);
      let pos = 0;
      let uncompressedSize: number | undefined;
      let compressedSize: number | undefined;
      let localHeaderOffset: number | undefined;
      let diskNumberStart: number | undefined;

      if (needUncompressed) {
        if (pos + 8 > payload.length) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            "Truncated ZIP64 uncompressedSize field."
          );
        }
        uncompressedSize = bigIntToSafeNumber(payload.readBigUInt64LE(pos), "uncompressedSize");
        pos += 8;
      }
      if (needCompressed) {
        if (pos + 8 > payload.length) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            "Truncated ZIP64 compressedSize field."
          );
        }
        compressedSize = bigIntToSafeNumber(payload.readBigUInt64LE(pos), "compressedSize");
        pos += 8;
      }
      if (needOffset) {
        if (pos + 8 > payload.length) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            "Truncated ZIP64 localHeaderOffset field."
          );
        }
        localHeaderOffset = bigIntToSafeNumber(payload.readBigUInt64LE(pos), "localHeaderOffset");
        pos += 8;
      }
      if (needDisk) {
        if (pos + 4 > payload.length) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            "Truncated ZIP64 diskNumberStart field."
          );
        }
        diskNumberStart = payload.readUInt32LE(pos);
      }

      return {
        ...(uncompressedSize !== undefined ? { uncompressedSize } : {}),
        ...(compressedSize !== undefined ? { compressedSize } : {}),
        ...(localHeaderOffset !== undefined ? { localHeaderOffset } : {}),
        ...(diskNumberStart !== undefined ? { diskNumberStart } : {})
      };
    }
    cursor += 4 + dataSize;
  }
  return null;
}

function stripZip64ExtraField(extra: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    if (cursor + 4 + dataSize > extra.length) {
      break;
    }
    if (headerId !== ZIP64_EXTRA_HEADER_ID) {
      chunks.push(extra.subarray(cursor, cursor + 4 + dataSize));
    }
    cursor += 4 + dataSize;
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

function buildZip64ExtraField(params: {
  readonly uncompressedSize?: number;
  readonly compressedSize?: number;
  readonly localHeaderOffset?: number;
}): Buffer {
  const parts: Buffer[] = [];
  if (params.uncompressedSize !== undefined) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt(params.uncompressedSize), 0);
    parts.push(b);
  }
  if (params.compressedSize !== undefined) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt(params.compressedSize), 0);
    parts.push(b);
  }
  if (params.localHeaderOffset !== undefined) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt(params.localHeaderOffset), 0);
    parts.push(b);
  }
  if (parts.length === 0) {
    return Buffer.alloc(0);
  }
  const payload = Buffer.concat(parts);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt16LE(ZIP64_EXTRA_HEADER_ID, 0);
  header.writeUInt16LE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function validateZipEntryName(
  name: string,
  compressedSize: number,
  uncompressedSize: number
): void {
  if (name.length === 0 || CONTROL_CHAR_PATTERN.test(name)) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP entry name "${name}" is empty or contains forbidden control characters.`
    );
  }
  if (name.includes("\\")) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP entry name "${name}" contains forbidden backslash separator.`
    );
  }
  if (name.startsWith("/") || WINDOWS_DRIVE_PATTERN.test(name)) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP entry name "${name}" is an absolute or drive-letter path.`
    );
  }
  const isDirectoryEntry = name.endsWith("/");
  if (isDirectoryEntry && (compressedSize !== 0 || uncompressedSize !== 0)) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP directory entry "${name}" has non-zero payload size.`
    );
  }
  const trimmedTrailing = isDirectoryEntry ? name.slice(0, -1) : name;
  if (trimmedTrailing.length === 0) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP entry name "${name}" is invalid.`
    );
  }
  const segments = trimmedTrailing.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `ZIP entry name "${name}" contains forbidden traversal or empty segment "${seg}".`
      );
    }
    if (seg.includes(":")) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `ZIP entry name "${name}" contains forbidden colon character in segment "${seg}".`
      );
    }
  }
}

function readAndValidateZipEntries(
  fd: number,
  archiveSize: number,
  limits: ZipArchiveSecurityLimits
): {
  readonly entries: readonly ParsedZipEntry[];
  readonly totalUncompressedBytes: number;
} {
  const maxArchiveBytes = limits.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxSingle = limits.maxSingleUncompressedBytes ?? DEFAULT_MAX_SINGLE_UNCOMPRESSED_BYTES;
  const maxTotal = limits.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES;
  const maxRatio = limits.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;

  if (archiveSize < 22) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Archive is too small (${archiveSize} bytes) to be a valid ZIP container.`
    );
  }
  if (archiveSize > maxArchiveBytes) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Archive size (${archiveSize} bytes) exceeds maximum permitted limit (${maxArchiveBytes} bytes).`
    );
  }

  // Locate EOCD record from end of file.
  const searchLength = Math.min(archiveSize, 22 + 65535);
  const searchStart = archiveSize - searchLength;
  const tail = readExact(fd, searchStart, searchLength);

  let eocdOffsetInTail = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tail.length) {
        eocdOffsetInTail = i;
        break;
      }
    }
  }
  if (eocdOffsetInTail === -1) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      "Unable to locate a valid ZIP End of Central Directory record (corrupt archive or trailing garbage)."
    );
  }

  const eocdFileOffset = searchStart + eocdOffsetInTail;
  let diskNumber = tail.readUInt16LE(eocdOffsetInTail + 4);
  let cdStartDisk = tail.readUInt16LE(eocdOffsetInTail + 6);
  let entriesOnDisk = tail.readUInt16LE(eocdOffsetInTail + 8);
  let totalEntries = tail.readUInt16LE(eocdOffsetInTail + 10);
  let cdSize = tail.readUInt32LE(eocdOffsetInTail + 12);
  let cdOffset = tail.readUInt32LE(eocdOffsetInTail + 16);
  let cdCeilingOffset = eocdFileOffset;

  const needsZip64 =
    diskNumber === UINT16_MAX ||
    cdStartDisk === UINT16_MAX ||
    entriesOnDisk === UINT16_MAX ||
    totalEntries === UINT16_MAX ||
    cdSize === UINT32_MAX ||
    cdOffset === UINT32_MAX;

  const hasZip64Locator =
    eocdFileOffset >= 20 &&
    readExact(fd, eocdFileOffset - 20, 4).readUInt32LE(0) === SIG_ZIP64_EOCD_LOCATOR;

  if (needsZip64 || hasZip64Locator) {
    if (!hasZip64Locator) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        "ZIP64 sentinel values present without a valid ZIP64 EOCD Locator."
      );
    }
    const locator = readExact(fd, eocdFileOffset - 20, 20);
    const zip64Disk = locator.readUInt32LE(4);
    const zip64EocdOffset = bigIntToSafeNumber(locator.readBigUInt64LE(8), "zip64EocdOffset");
    const totalDisks = locator.readUInt32LE(16);
    if (zip64Disk !== 0 || totalDisks > 1) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        "Multi-disk ZIP64 archives are not supported."
      );
    }
    if (zip64EocdOffset + 56 > eocdFileOffset - 20) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        "ZIP64 EOCD offset is out of archive bounds."
      );
    }
    const z64 = readExact(fd, zip64EocdOffset, 56);
    if (z64.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        "Invalid ZIP64 End of Central Directory signature."
      );
    }
    diskNumber = z64.readUInt32LE(16);
    cdStartDisk = z64.readUInt32LE(20);
    entriesOnDisk = bigIntToSafeNumber(z64.readBigUInt64LE(24), "zip64EntriesOnDisk");
    totalEntries = bigIntToSafeNumber(z64.readBigUInt64LE(32), "zip64TotalEntries");
    cdSize = bigIntToSafeNumber(z64.readBigUInt64LE(40), "zip64CdSize");
    cdOffset = bigIntToSafeNumber(z64.readBigUInt64LE(48), "zip64CdOffset");
    cdCeilingOffset = zip64EocdOffset;
  }

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      "Multi-disk or inconsistent ZIP Central Directory metadata is forbidden."
    );
  }
  if (totalEntries === 0 || totalEntries > maxEntries) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP entry count (${totalEntries}) is outside permitted bounds (1..${maxEntries}).`
    );
  }
  if (cdOffset + cdSize > cdCeilingOffset) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      "ZIP Central Directory extends beyond EOCD boundary."
    );
  }
  if (cdSize > 128 * 1024 * 1024) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `ZIP Central Directory size (${cdSize} bytes) exceeds safe inspection limit.`
    );
  }

  const cdBuf = readExact(fd, cdOffset, cdSize);
  const entries: ParsedZipEntry[] = [];
  const seenNamesExact = new Set<string>();
  const seenNamesLower = new Set<string>();
  let totalUncompressedBytes = 0;
  let cursor = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdBuf.length) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Truncated Central Directory entry #${i}.`
      );
    }
    if (cdBuf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR_HEADER) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Invalid Central Directory header signature at entry #${i}.`
      );
    }

    const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
    const versionNeeded = cdBuf.readUInt16LE(cursor + 6);
    const flags = cdBuf.readUInt16LE(cursor + 8);
    const compressionMethod = cdBuf.readUInt16LE(cursor + 10);
    const modTime = cdBuf.readUInt16LE(cursor + 12);
    const modDate = cdBuf.readUInt16LE(cursor + 14);
    const crc32 = cdBuf.readUInt32LE(cursor + 16);
    let compressedSize = cdBuf.readUInt32LE(cursor + 20);
    let uncompressedSize = cdBuf.readUInt32LE(cursor + 24);
    const nameLen = cdBuf.readUInt16LE(cursor + 28);
    const extraLen = cdBuf.readUInt16LE(cursor + 30);
    const commentLen = cdBuf.readUInt16LE(cursor + 32);
    let diskStart = cdBuf.readUInt16LE(cursor + 34);
    const internalAttrs = cdBuf.readUInt16LE(cursor + 36);
    const externalAttrs = cdBuf.readUInt32LE(cursor + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(cursor + 42);

    const endOfRecord = cursor + 46 + nameLen + extraLen + commentLen;
    if (endOfRecord > cdBuf.length) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Central Directory entry #${i} exceeds Central Directory size.`
      );
    }

    const nameBytes = Buffer.from(cdBuf.subarray(cursor + 46, cursor + 46 + nameLen));
    const centralExtraField = Buffer.from(
      cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen)
    );
    const commentBytes = Buffer.from(
      cdBuf.subarray(cursor + 46 + nameLen + extraLen, endOfRecord)
    );
    cursor = endOfRecord;

    if (
      uncompressedSize === UINT32_MAX ||
      compressedSize === UINT32_MAX ||
      localHeaderOffset === UINT32_MAX ||
      diskStart === UINT16_MAX
    ) {
      const z64 = parseZip64ExtraField(
        centralExtraField,
        uncompressedSize === UINT32_MAX,
        compressedSize === UINT32_MAX,
        localHeaderOffset === UINT32_MAX,
        diskStart === UINT16_MAX
      );
      if (z64 === null) {
        throw new ArchiveSecurityError(
          "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
          `Central Directory entry #${i} uses ZIP64 sentinel without ZIP64 extra field.`
        );
      }
      if (z64.uncompressedSize !== undefined) uncompressedSize = z64.uncompressedSize;
      if (z64.compressedSize !== undefined) compressedSize = z64.compressedSize;
      if (z64.localHeaderOffset !== undefined) localHeaderOffset = z64.localHeaderOffset;
      if (z64.diskNumberStart !== undefined) diskStart = z64.diskNumberStart;
    }

    if (diskStart !== 0) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `ZIP entry #${i} references non-zero disk ${diskStart}.`
      );
    }
    if ((flags & 0x0001) !== 0) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Encrypted ZIP entry #${i} is forbidden in Android signing pipelines.`
      );
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Unsupported ZIP compression method ${compressionMethod} on entry #${i} (allowed: 0=Stored, 8=Deflate).`
      );
    }
    // Reject Unix symlink entries (mode 0120000 in upper 16 bits of external attributes).
    if ((versionMadeBy >>> 8) === 3 && (((externalAttrs >>> 16) & 0o170000) === 0o120000)) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `ZIP symlink entry #${i} is forbidden.`
      );
    }

    const name = nameBytes.toString("utf8");
    validateZipEntryName(name, compressedSize, uncompressedSize);

    const lowerName = name.toLowerCase();
    if (seenNamesExact.has(name) || seenNamesLower.has(lowerName)) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Duplicate or case-colliding ZIP entry detected: "${name}".`
      );
    }
    seenNamesExact.add(name);
    seenNamesLower.add(lowerName);

    if (uncompressedSize > maxSingle) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `ZIP entry "${name}" uncompressed size (${uncompressedSize} bytes) exceeds limit (${maxSingle} bytes).`
      );
    }
    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > maxTotal) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Total uncompressed archive size exceeds limit (${maxTotal} bytes).`
      );
    }
    if (
      compressionMethod === 8 &&
      uncompressedSize >= RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
      (compressedSize === 0 || uncompressedSize / compressedSize > maxRatio)
    ) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `ZIP entry "${name}" exceeds safe decompression ratio limit (uncompressed=${uncompressedSize}, compressed=${compressedSize}).`
      );
    }
    if (compressionMethod === 0 && compressedSize !== uncompressedSize) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Stored ZIP entry "${name}" has mismatched compressedSize (${compressedSize}) and uncompressedSize (${uncompressedSize}).`
      );
    }

    // Validate Local File Header parity against Central Directory.
    if (localHeaderOffset + 30 > cdOffset) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Local File Header offset for "${name}" exceeds Central Directory start.`
      );
    }
    const lfh = readExact(fd, localHeaderOffset, 30);
    if (lfh.readUInt32LE(0) !== SIG_LOCAL_FILE_HEADER) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Invalid Local File Header signature for "${name}".`
      );
    }
    const lfhFlags = lfh.readUInt16LE(6);
    const lfhMethod = lfh.readUInt16LE(8);
    const lfhCrc = lfh.readUInt32LE(14);
    let lfhCompressed = lfh.readUInt32LE(18);
    let lfhUncompressed = lfh.readUInt32LE(22);
    const lfhNameLen = lfh.readUInt16LE(26);
    const lfhExtraLen = lfh.readUInt16LE(28);

    const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataOffset + compressedSize > cdOffset) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Entry "${name}" payload extends past Central Directory start.`
      );
    }

    const lfhNameAndExtra = readExact(fd, localHeaderOffset + 30, lfhNameLen + lfhExtraLen);
    const lfhNameBytes = lfhNameAndExtra.subarray(0, lfhNameLen);
    const localExtraField = Buffer.from(lfhNameAndExtra.subarray(lfhNameLen));

    if (!lfhNameBytes.equals(nameBytes)) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Local File Header name mismatch against Central Directory for "${name}".`
      );
    }
    if (lfhMethod !== compressionMethod || (lfhFlags & 0x0001) !== 0) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Local File Header compression/encryption mismatch for "${name}".`
      );
    }
    const usesDataDescriptor = (lfhFlags & 0x0008) !== 0;
    if (!usesDataDescriptor) {
      if (lfhUncompressed === UINT32_MAX || lfhCompressed === UINT32_MAX) {
        const lfhZ64 = parseZip64ExtraField(
          localExtraField,
          lfhUncompressed === UINT32_MAX,
          lfhCompressed === UINT32_MAX,
          false,
          false
        );
        if (lfhZ64 === null) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            `Local File Header for "${name}" uses ZIP64 sentinel without ZIP64 extra field.`
          );
        }
        if (lfhZ64.uncompressedSize !== undefined) lfhUncompressed = lfhZ64.uncompressedSize;
        if (lfhZ64.compressedSize !== undefined) lfhCompressed = lfhZ64.compressedSize;
      }
      if (
        lfhCrc !== crc32 ||
        lfhCompressed !== compressedSize ||
        lfhUncompressed !== uncompressedSize
      ) {
        throw new ArchiveSecurityError(
          "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
          `Local File Header size/CRC mismatch against Central Directory for "${name}".`
        );
      }
    }

    entries.push({
      name,
      nameBytes,
      versionMadeBy,
      versionNeeded,
      flags,
      compressionMethod,
      modTime,
      modDate,
      crc32,
      compressedSize,
      uncompressedSize,
      internalAttrs,
      externalAttrs,
      localHeaderOffset,
      dataOffset,
      dataEndOffset: dataOffset + compressedSize,
      localExtraField,
      centralExtraField,
      commentBytes
    });
  }

  if (cursor !== cdBuf.length) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Central Directory contains ${cdBuf.length - cursor} trailing unexpected byte(s).`
    );
  }

  // Verify no two entries' local header/data byte ranges overlap (defeats ZIP polyglots/bombs).
  const byOffset = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  for (let i = 1; i < byOffset.length; i += 1) {
    const prev = byOffset[i - 1]!;
    const curr = byOffset[i]!;
    if (prev.dataEndOffset > curr.localHeaderOffset) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Overlapping ZIP entry byte ranges detected between "${prev.name}" and "${curr.name}".`
      );
    }
  }

  return { entries, totalUncompressedBytes };
}

function readBoundedEntryPayload(
  fd: number,
  entry: ParsedZipEntry,
  maxBytes: number
): Buffer {
  if (entry.uncompressedSize > maxBytes) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Entry "${entry.name}" (${entry.uncompressedSize} bytes) exceeds bounded read limit (${maxBytes} bytes).`
    );
  }
  const raw = readExact(fd, entry.dataOffset, entry.compressedSize);
  const inflated =
    entry.compressionMethod === 0
      ? raw
      : inflateRawSync(raw, { maxOutputLength: Math.max(1, maxBytes) });
  if (inflated.length !== entry.uncompressedSize) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Entry "${entry.name}" inflated length (${inflated.length}) does not match ZIP header (${entry.uncompressedSize}).`
    );
  }
  const actualCrc = computeCrc32(inflated);
  if (actualCrc !== entry.crc32) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `CRC-32 mismatch on ZIP entry "${entry.name}" (expected 0x${entry.crc32.toString(16)}, actual 0x${actualCrc.toString(16)}).`
    );
  }
  return inflated;
}

type MetaInfEntryKind =
  | { readonly kind: "not_meta_inf" }
  | { readonly kind: "manifest" }
  | { readonly kind: "signature_sf"; readonly baseName: string }
  | { readonly kind: "signature_block"; readonly baseName: string; readonly algorithm: "RSA" | "DSA" | "EC" }
  | { readonly kind: "signature_sig_custom" }
  | { readonly kind: "unsupported_signature_format" }
  | { readonly kind: "non_signature_meta_inf" };

/**
 * Classifies a ZIP entry per Oracle JDK 21 JAR File Specification ("Signed JAR File"):
 * Only top-level files directly under `META-INF/` (case-insensitive) are JAR signature files:
 * - `META-INF/MANIFEST.MF`
 * - `META-INF/*.SF`
 * - `META-INF/*.RSA`, `META-INF/*.DSA`, `META-INF/*.EC`
 * - `META-INF/SIG-*`
 * Legitimate non-signature files under `META-INF/` (e.g. `META-INF/com/android/...`,
 * `META-INF/services/...`, `META-INF/*.version`) are classified as `non_signature_meta_inf`
 * and preserved untouched.
 */
function classifyMetaInfEntry(entryName: string): MetaInfEntryKind {
  const upper = entryName.toUpperCase();
  if (!upper.startsWith("META-INF/")) {
    return { kind: "not_meta_inf" };
  }
  const remainder = upper.slice("META-INF/".length);
  if (remainder.length === 0 || remainder.includes("/")) {
    return { kind: "non_signature_meta_inf" };
  }
  if (remainder === "MANIFEST.MF") {
    return { kind: "manifest" };
  }
  if (remainder.startsWith("SIG-")) {
    return { kind: "signature_sig_custom" };
  }
  if (remainder.endsWith(".SF") && remainder.length > 3) {
    return { kind: "signature_sf", baseName: remainder.slice(0, -3) };
  }
  if (remainder.endsWith(".RSA") && remainder.length > 4) {
    return { kind: "signature_block", baseName: remainder.slice(0, -4), algorithm: "RSA" };
  }
  if (remainder.endsWith(".DSA") && remainder.length > 4) {
    return { kind: "signature_block", baseName: remainder.slice(0, -4), algorithm: "DSA" };
  }
  if (remainder.endsWith(".EC") && remainder.length > 3) {
    return { kind: "signature_block", baseName: remainder.slice(0, -3), algorithm: "EC" };
  }
  if (
    remainder.endsWith(".PKCS7") ||
    remainder.endsWith(".P7S") ||
    remainder.endsWith(".P7B") ||
    remainder.endsWith(".SIG")
  ) {
    return { kind: "unsupported_signature_format" };
  }
  return { kind: "non_signature_meta_inf" };
}

function wrapManifestLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 70) {
    return line;
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = 70;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      limit = 70;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.join("\r\n");
}

function isDigestManifestAttribute(headerName: string): boolean {
  return (
    /^-?digest-algorithms$/i.test(headerName) ||
    /-digest$/i.test(headerName) ||
    /-digest-manifest(?:-main-attributes)?$/i.test(headerName)
  );
}

/**
 * Normalizes `META-INF/MANIFEST.MF` per Oracle JAR File Specification when preparing
 * an AAB for clean re-signing:
 * - Preserves legitimate main attributes (`Manifest-Version`, `Created-By`, etc.) while
 *   stripping any digest headers from the main section.
 * - Strips all cryptographic digest attributes (`*-Digest`, `Digest-Algorithms`) from
 *   individual file sections.
 * - Drops per-entry sections that only contained `Name:` + digest attributes, while
 *   preserving per-entry sections carrying legitimate non-digest attributes.
 */
export function sanitizeJarManifest(rawManifestText: string): string {
  const normalized = rawManifestText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");

  const sections: string[][] = [];
  let currentSection: string[] = [];

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      if (currentSection.length > 0) {
        sections.push(currentSection);
        currentSection = [];
      }
      continue;
    }
    if (rawLine.startsWith(" ")) {
      if (currentSection.length === 0) {
        throw new ArchiveSecurityError(
          "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
          "Malformed META-INF/MANIFEST.MF: continuation line without preceding header."
        );
      }
      currentSection[currentSection.length - 1] += rawLine.slice(1);
    } else {
      currentSection.push(rawLine);
    }
  }
  if (currentSection.length > 0) {
    sections.push(currentSection);
  }

  const parseHeader = (line: string): { readonly name: string; readonly value: string } => {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Malformed META-INF/MANIFEST.MF header line (missing colon).`
      );
    }
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trimStart();
    return { name, value };
  };

  const outSections: string[][] = [];
  const mainHeaders: string[] = [];
  let hasManifestVersion = false;

  if (sections.length > 0) {
    for (const line of sections[0]!) {
      const { name, value } = parseHeader(line);
      if (isDigestManifestAttribute(name)) {
        continue;
      }
      if (name.toLowerCase() === "manifest-version") {
        hasManifestVersion = true;
      }
      mainHeaders.push(wrapManifestLine(`${name}: ${value}`));
    }
  }
  if (!hasManifestVersion) {
    mainHeaders.unshift("Manifest-Version: 1.0");
  }
  outSections.push(mainHeaders);

  for (let i = 1; i < sections.length; i += 1) {
    const sec = sections[i]!;
    let nameLine: string | null = null;
    const nonDigestAttrs: string[] = [];
    for (const line of sec) {
      const { name, value } = parseHeader(line);
      if (name.toLowerCase() === "name") {
        nameLine = wrapManifestLine(`Name: ${value}`);
        continue;
      }
      if (isDigestManifestAttribute(name)) {
        continue;
      }
      nonDigestAttrs.push(wrapManifestLine(`${name}: ${value}`));
    }
    // Preserve per-entry section ONLY if it carries legitimate non-digest attributes.
    if (nameLine !== null && nonDigestAttrs.length > 0) {
      outSections.push([nameLine, ...nonDigestAttrs]);
    }
  }

  return `${outSections.map((lines) => lines.join("\r\n")).join("\r\n\r\n")}\r\n\r\n`;
}

/**
 * Inspects an Android App Bundle (`.aab`) ZIP structure, validates archive security invariants,
 * confirms required AAB payload markers (`BundleConfig.pb` and module `AndroidManifest.xml`),
 * and cryptographically parses every top-level `META-INF/` JAR signature set.
 */
export function inspectAabArchive(
  aabPath: string,
  limits: ZipArchiveSecurityLimits = {}
): AabArchiveInspection {
  const maxSigBytes = limits.maxSignatureEntryBytes ?? DEFAULT_MAX_SIGNATURE_ENTRY_BYTES;
  const stat = lstatSync(aabPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `AAB path must be a regular non-symlink file: "${aabPath}".`
    );
  }

  const fd = openSync(aabPath, "r");
  try {
    const { entries, totalUncompressedBytes } = readAndValidateZipEntries(fd, stat.size, limits);

    const hasBundleConfig = entries.some(
      (e) => e.name === "BundleConfig.pb" && e.uncompressedSize > 0
    );
    const hasModuleManifest = entries.some(
      (e) => /^[A-Za-z0-9_.-]+\/manifest\/AndroidManifest\.xml$/.test(e.name) && e.uncompressedSize > 0
    );
    if (!hasBundleConfig || !hasModuleManifest) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `Archive "${aabPath}" is missing required Android App Bundle structure (BundleConfig.pb=${String(hasBundleConfig)}, module AndroidManifest.xml=${String(hasModuleManifest)}).`
      );
    }

    let manifestEntryName: string | null = null;
    const sfEntries = new Map<string, ParsedZipEntry>();
    const blockEntries = new Map<
      string,
      { readonly entry: ParsedZipEntry; readonly algorithm: "RSA" | "DSA" | "EC" }
    >();
    const customSigEntries: string[] = [];
    const allSignatureEntryNames: string[] = [];

    for (const entry of entries) {
      const kind = classifyMetaInfEntry(entry.name);
      switch (kind.kind) {
        case "manifest":
          manifestEntryName = entry.name;
          break;
        case "signature_sf":
          sfEntries.set(kind.baseName, entry);
          allSignatureEntryNames.push(entry.name);
          break;
        case "signature_block":
          if (blockEntries.has(kind.baseName)) {
            throw new ArchiveSecurityError(
              "REL_UNEXPECTED_SIGNATURE_FORMAT",
              `Multiple signature block files share base name "${kind.baseName}" in META-INF/.`
            );
          }
          blockEntries.set(kind.baseName, { entry, algorithm: kind.algorithm });
          allSignatureEntryNames.push(entry.name);
          break;
        case "signature_sig_custom":
          customSigEntries.push(entry.name);
          allSignatureEntryNames.push(entry.name);
          break;
        case "unsupported_signature_format":
          throw new ArchiveSecurityError(
            "REL_UNEXPECTED_SIGNATURE_FORMAT",
            `Unsupported or unrecognized signature format entry under META-INF/: "${entry.name}".`
          );
        case "not_meta_inf":
        case "non_signature_meta_inf":
          break;
      }
    }

    // Verify exact 1-to-1 pairing of every .SF and .RSA/.DSA/.EC file.
    for (const baseName of sfEntries.keys()) {
      if (!blockEntries.has(baseName)) {
        throw new ArchiveSecurityError(
          "REL_UNEXPECTED_SIGNATURE_FORMAT",
          `Orphan JAR signature file "META-INF/${baseName}.SF" lacks a corresponding .RSA/.DSA/.EC block file.`
        );
      }
    }
    for (const baseName of blockEntries.keys()) {
      if (!sfEntries.has(baseName)) {
        throw new ArchiveSecurityError(
          "REL_UNEXPECTED_SIGNATURE_FORMAT",
          `Orphan JAR signature block "${blockEntries.get(baseName)!.entry.name}" lacks a corresponding .SF file.`
        );
      }
    }

    const signatureSets: AabSignatureSetInfo[] = [];
    for (const [baseName, sfEntry] of sfEntries.entries()) {
      // Validate .SF payload integrity (CRC-32 + bounded inflate).
      readBoundedEntryPayload(fd, sfEntry, maxSigBytes);

      const block = blockEntries.get(baseName)!;
      const derBytes = readBoundedEntryPayload(fd, block.entry, maxSigBytes);
      let parsedPkcs7;
      try {
        parsedPkcs7 = inspectPkcs7SignatureBlock(derBytes);
      } catch (error) {
        throw new ArchiveSecurityError(
          "REL_UNEXPECTED_SIGNATURE_FORMAT",
          `Failed to parse PKCS#7 certificate block "${block.entry.name}": ${error instanceof Error ? error.message : String(error)}`
        );
      }

      signatureSets.push({
        baseName,
        sfEntryName: sfEntry.name,
        blockEntryName: block.entry.name,
        blockAlgorithm: block.algorithm,
        signers: parsedPkcs7.signers
      });
    }

    return {
      archivePath: aabPath,
      archiveSizeBytes: stat.size,
      entryCount: entries.length,
      totalUncompressedBytes,
      hasManifest: manifestEntryName !== null,
      manifestEntryName,
      signatureSets,
      customSigEntries,
      allSignatureEntryNames,
      entries
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Validates an APK's ZIP archive security and basic Android APK payload markers
 * (`AndroidManifest.xml`) before alignment and signing.
 */
export function inspectApkArchiveStructure(
  apkPath: string,
  limits: ZipArchiveSecurityLimits = {}
): {
  readonly archiveSizeBytes: number;
  readonly entryCount: number;
  readonly totalUncompressedBytes: number;
} {
  const stat = lstatSync(apkPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `APK path must be a regular non-symlink file: "${apkPath}".`
    );
  }
  const fd = openSync(apkPath, "r");
  try {
    const { entries, totalUncompressedBytes } = readAndValidateZipEntries(fd, stat.size, limits);
    const hasAndroidManifest = entries.some(
      (e) => e.name === "AndroidManifest.xml" && e.uncompressedSize > 0
    );
    if (!hasAndroidManifest) {
      throw new ArchiveSecurityError(
        "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
        `APK archive "${apkPath}" is missing root AndroidManifest.xml.`
      );
    }
    return {
      archiveSizeBytes: stat.size,
      entryCount: entries.length,
      totalUncompressedBytes
    };
  } finally {
    closeSync(fd);
  }
}

export interface SanitizeAabResult {
  readonly outputPath: string;
  readonly removedSignatureEntries: readonly string[];
  readonly manifestNormalized: boolean;
  readonly preservedEntryCount: number;
  readonly verifiedSanitizedInspection: AabArchiveInspection;
}

/**
 * Safely normalizes an AAB into an isolated destination working copy for clean re-signing:
 * - Never modifies the original source AAB in place.
 * - Removes top-level JAR signature entries (`META-INF/*.SF`, `*.RSA`, `*.DSA`, `*.EC`, `SIG-*`).
 * - Normalizes `META-INF/MANIFEST.MF` (stripping stale digest attributes while keeping
 *   legitimate main and non-digest entry attributes).
 * - Preserves all non-signature `META-INF/` metadata and all Android App Bundle entries
 *   without recompression, while verifying every copied entry's compressed payload integrity.
 * - Re-inspects the written working copy to verify structural integrity and zero remaining signatures.
 */
export function sanitizeAabArchiveForResigning(
  sourceAabPath: string,
  destinationWorkingAabPath: string,
  limits: ZipArchiveSecurityLimits = {}
): SanitizeAabResult {
  const inspection = inspectAabArchive(sourceAabPath, limits);
  const maxSigBytes = limits.maxSignatureEntryBytes ?? DEFAULT_MAX_SIGNATURE_ENTRY_BYTES;
  const maxSingle = limits.maxSingleUncompressedBytes ?? DEFAULT_MAX_SINGLE_UNCOMPRESSED_BYTES;
  const removedSet = new Set(inspection.allSignatureEntryNames);

  const srcFd = openSync(sourceAabPath, "r");
  const dstFd = openSync(destinationWorkingAabPath, "wx");

  interface WrittenCentralEntry {
    readonly nameBytes: Buffer;
    readonly versionMadeBy: number;
    readonly versionNeeded: number;
    readonly flags: number;
    readonly compressionMethod: number;
    readonly modTime: number;
    readonly modDate: number;
    readonly crc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly internalAttrs: number;
    readonly externalAttrs: number;
    readonly localHeaderOffset: number;
    readonly centralExtraBase: Buffer;
    readonly commentBytes: Buffer;
  }

  const writtenEntries: WrittenCentralEntry[] = [];
  let outOffset = 0;
  let manifestNormalized = false;

  const writeEntry = (params: {
    readonly nameBytes: Buffer;
    readonly versionMadeBy: number;
    readonly versionNeeded: number;
    readonly flags: number;
    readonly compressionMethod: number;
    readonly modTime: number;
    readonly modDate: number;
    readonly crc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly internalAttrs: number;
    readonly externalAttrs: number;
    readonly localExtraBase: Buffer;
    readonly centralExtraBase: Buffer;
    readonly commentBytes: Buffer;
    readonly writeData: () => void;
  }): void => {
    const localHeaderOffset = outOffset;
    // Clear bit 3 (data descriptor) because exact CRC-32 and sizes are written up front.
    const cleanFlags = params.flags & ~0x0008;
    const needLocalZip64 =
      params.compressedSize >= UINT32_MAX || params.uncompressedSize >= UINT32_MAX;
    const localZ64 = needLocalZip64
      ? buildZip64ExtraField({
          uncompressedSize: params.uncompressedSize,
          compressedSize: params.compressedSize
        })
      : Buffer.alloc(0);
    const localExtra =
      localZ64.length > 0
        ? Buffer.concat([stripZip64ExtraField(params.localExtraBase), localZ64])
        : stripZip64ExtraField(params.localExtraBase);

    const versionNeeded = needLocalZip64 ? Math.max(params.versionNeeded, 45) : params.versionNeeded;
    const lfh = Buffer.allocUnsafe(30);
    lfh.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
    lfh.writeUInt16LE(versionNeeded, 4);
    lfh.writeUInt16LE(cleanFlags, 6);
    lfh.writeUInt16LE(params.compressionMethod, 8);
    lfh.writeUInt16LE(params.modTime, 10);
    lfh.writeUInt16LE(params.modDate, 12);
    lfh.writeUInt32LE(params.crc32 >>> 0, 14);
    lfh.writeUInt32LE(needLocalZip64 ? UINT32_MAX : params.compressedSize, 18);
    lfh.writeUInt32LE(needLocalZip64 ? UINT32_MAX : params.uncompressedSize, 22);
    lfh.writeUInt16LE(params.nameBytes.length, 26);
    lfh.writeUInt16LE(localExtra.length, 28);

    writeAll(dstFd, lfh);
    writeAll(dstFd, params.nameBytes);
    if (localExtra.length > 0) {
      writeAll(dstFd, localExtra);
    }
    params.writeData();
    outOffset += 30 + params.nameBytes.length + localExtra.length + params.compressedSize;

    writtenEntries.push({
      nameBytes: params.nameBytes,
      versionMadeBy: params.versionMadeBy,
      versionNeeded,
      flags: cleanFlags,
      compressionMethod: params.compressionMethod,
      modTime: params.modTime,
      modDate: params.modDate,
      crc32: params.crc32 >>> 0,
      compressedSize: params.compressedSize,
      uncompressedSize: params.uncompressedSize,
      internalAttrs: params.internalAttrs,
      externalAttrs: params.externalAttrs,
      localHeaderOffset,
      centralExtraBase: stripZip64ExtraField(params.centralExtraBase),
      commentBytes: params.commentBytes
    });
  };

  try {
    for (const entry of inspection.entries) {
      if (removedSet.has(entry.name)) {
        continue;
      }

      if (inspection.manifestEntryName !== null && entry.name === inspection.manifestEntryName) {
        const rawManifestBuf = readBoundedEntryPayload(srcFd, entry, maxSigBytes);
        const sanitizedText = sanitizeJarManifest(rawManifestBuf.toString("utf8"));
        const uncompressedBuf = Buffer.from(sanitizedText, "utf8");
        const crc = computeCrc32(uncompressedBuf);
        const compressedBuf =
          entry.compressionMethod === 8 ? deflateRawSync(uncompressedBuf) : uncompressedBuf;
        const method = entry.compressionMethod === 8 ? 8 : 0;

        writeEntry({
          nameBytes: entry.nameBytes,
          versionMadeBy: entry.versionMadeBy,
          versionNeeded: entry.versionNeeded,
          flags: entry.flags | 0x0800,
          compressionMethod: method,
          modTime: entry.modTime,
          modDate: entry.modDate,
          crc32: crc,
          compressedSize: compressedBuf.length,
          uncompressedSize: uncompressedBuf.length,
          internalAttrs: entry.internalAttrs,
          externalAttrs: entry.externalAttrs,
          localExtraBase: entry.localExtraField,
          centralExtraBase: entry.centralExtraField,
          commentBytes: entry.commentBytes,
          writeData: () => writeAll(dstFd, compressedBuf)
        });
        manifestNormalized = true;
        continue;
      }

      // Verify payload integrity before/during copy:
      // - For Stored entries: stream-copy in chunks while computing CRC-32.
      // - For Deflate entries: verify decompression size & CRC-32 cleanly against header bounds,
      //   preserving original compressed bytes verbatim (zero recompression).
      if (entry.compressionMethod === 0) {
        let runningCrc = 0;
        writeEntry({
          nameBytes: entry.nameBytes,
          versionMadeBy: entry.versionMadeBy,
          versionNeeded: entry.versionNeeded,
          flags: entry.flags,
          compressionMethod: 0,
          modTime: entry.modTime,
          modDate: entry.modDate,
          crc32: entry.crc32,
          compressedSize: entry.compressedSize,
          uncompressedSize: entry.uncompressedSize,
          internalAttrs: entry.internalAttrs,
          externalAttrs: entry.externalAttrs,
          localExtraBase: entry.localExtraField,
          centralExtraBase: entry.centralExtraField,
          commentBytes: entry.commentBytes,
          writeData: () => {
            let remaining = entry.compressedSize;
            let readPos = entry.dataOffset;
            while (remaining > 0) {
              const chunkSize = Math.min(remaining, STREAM_CHUNK_BYTES);
              const chunk = readExact(srcFd, readPos, chunkSize);
              runningCrc = crc32Update(runningCrc, chunk);
              writeAll(dstFd, chunk);
              readPos += chunkSize;
              remaining -= chunkSize;
            }
          }
        });
        if (runningCrc !== entry.crc32) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            `Stored AAB entry "${entry.name}" failed CRC-32 verification during sanitization.`
          );
        }
      } else {
        const compressedRaw = readExact(srcFd, entry.dataOffset, entry.compressedSize);
        let inflated: Buffer;
        try {
          inflated = inflateRawSync(compressedRaw, {
            maxOutputLength: Math.max(1, Math.min(entry.uncompressedSize, maxSingle))
          });
        } catch (error) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            `Deflated AAB entry "${entry.name}" failed integrity decompression: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        if (inflated.length !== entry.uncompressedSize) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            `Deflated AAB entry "${entry.name}" uncompressed size mismatch (header=${entry.uncompressedSize}, actual=${inflated.length}).`
          );
        }
        const actualCrc = computeCrc32(inflated);
        if (actualCrc !== entry.crc32) {
          throw new ArchiveSecurityError(
            "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
            `Deflated AAB entry "${entry.name}" failed CRC-32 integrity verification.`
          );
        }

        writeEntry({
          nameBytes: entry.nameBytes,
          versionMadeBy: entry.versionMadeBy,
          versionNeeded: entry.versionNeeded,
          flags: entry.flags,
          compressionMethod: 8,
          modTime: entry.modTime,
          modDate: entry.modDate,
          crc32: entry.crc32,
          compressedSize: entry.compressedSize,
          uncompressedSize: entry.uncompressedSize,
          internalAttrs: entry.internalAttrs,
          externalAttrs: entry.externalAttrs,
          localExtraBase: entry.localExtraField,
          centralExtraBase: entry.centralExtraField,
          commentBytes: entry.commentBytes,
          writeData: () => writeAll(dstFd, compressedRaw)
        });
      }
    }

    // Write Central Directory.
    const cdStartOffset = outOffset;
    let cdTotalBytes = 0;

    for (const item of writtenEntries) {
      const needUncomp64 = item.uncompressedSize >= UINT32_MAX;
      const needComp64 = item.compressedSize >= UINT32_MAX;
      const needOffset64 = item.localHeaderOffset >= UINT32_MAX;
      const z64Extra =
        needUncomp64 || needComp64 || needOffset64
          ? buildZip64ExtraField({
              ...(needUncomp64 ? { uncompressedSize: item.uncompressedSize } : {}),
              ...(needComp64 ? { compressedSize: item.compressedSize } : {}),
              ...(needOffset64 ? { localHeaderOffset: item.localHeaderOffset } : {})
            })
          : Buffer.alloc(0);
      const centralExtra =
        z64Extra.length > 0 ? Buffer.concat([item.centralExtraBase, z64Extra]) : item.centralExtraBase;
      const versionNeeded =
        z64Extra.length > 0 ? Math.max(item.versionNeeded, 45) : item.versionNeeded;

      const cdh = Buffer.allocUnsafe(46);
      cdh.writeUInt32LE(SIG_CENTRAL_DIR_HEADER, 0);
      cdh.writeUInt16LE(item.versionMadeBy, 4);
      cdh.writeUInt16LE(versionNeeded, 6);
      cdh.writeUInt16LE(item.flags, 8);
      cdh.writeUInt16LE(item.compressionMethod, 10);
      cdh.writeUInt16LE(item.modTime, 12);
      cdh.writeUInt16LE(item.modDate, 14);
      cdh.writeUInt32LE(item.crc32 >>> 0, 16);
      cdh.writeUInt32LE(needComp64 ? UINT32_MAX : item.compressedSize, 20);
      cdh.writeUInt32LE(needUncomp64 ? UINT32_MAX : item.uncompressedSize, 24);
      cdh.writeUInt16LE(item.nameBytes.length, 28);
      cdh.writeUInt16LE(centralExtra.length, 30);
      cdh.writeUInt16LE(item.commentBytes.length, 32);
      cdh.writeUInt16LE(0, 34); // disk number start
      cdh.writeUInt16LE(item.internalAttrs, 36);
      cdh.writeUInt32LE(item.externalAttrs, 38);
      cdh.writeUInt32LE(needOffset64 ? UINT32_MAX : item.localHeaderOffset, 42);

      writeAll(dstFd, cdh);
      writeAll(dstFd, item.nameBytes);
      if (centralExtra.length > 0) {
        writeAll(dstFd, centralExtra);
      }
      if (item.commentBytes.length > 0) {
        writeAll(dstFd, item.commentBytes);
      }
      cdTotalBytes += 46 + item.nameBytes.length + centralExtra.length + item.commentBytes.length;
    }

    const needZip64Eocd =
      writtenEntries.length >= UINT16_MAX ||
      cdTotalBytes >= UINT32_MAX ||
      cdStartOffset >= UINT32_MAX;

    if (needZip64Eocd) {
      const zip64EocdOffset = cdStartOffset + cdTotalBytes;
      const z64Eocd = Buffer.allocUnsafe(56);
      z64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0);
      z64Eocd.writeBigUInt64LE(44n, 4);
      z64Eocd.writeUInt16LE(45, 12);
      z64Eocd.writeUInt16LE(45, 14);
      z64Eocd.writeUInt32LE(0, 16);
      z64Eocd.writeUInt32LE(0, 20);
      z64Eocd.writeBigUInt64LE(BigInt(writtenEntries.length), 24);
      z64Eocd.writeBigUInt64LE(BigInt(writtenEntries.length), 32);
      z64Eocd.writeBigUInt64LE(BigInt(cdTotalBytes), 40);
      z64Eocd.writeBigUInt64LE(BigInt(cdStartOffset), 48);
      writeAll(dstFd, z64Eocd);

      const z64Locator = Buffer.allocUnsafe(20);
      z64Locator.writeUInt32LE(SIG_ZIP64_EOCD_LOCATOR, 0);
      z64Locator.writeUInt32LE(0, 4);
      z64Locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
      z64Locator.writeUInt32LE(1, 16);
      writeAll(dstFd, z64Locator);
    }

    const eocd = Buffer.allocUnsafe(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(writtenEntries.length >= UINT16_MAX ? UINT16_MAX : writtenEntries.length, 8);
    eocd.writeUInt16LE(writtenEntries.length >= UINT16_MAX ? UINT16_MAX : writtenEntries.length, 10);
    eocd.writeUInt32LE(cdTotalBytes >= UINT32_MAX ? UINT32_MAX : cdTotalBytes, 12);
    eocd.writeUInt32LE(cdStartOffset >= UINT32_MAX ? UINT32_MAX : cdStartOffset, 16);
    eocd.writeUInt16LE(0, 20);
    writeAll(dstFd, eocd);
  } finally {
    closeSync(srcFd);
    closeSync(dstFd);
  }

  // Post-sanitization integrity re-verification: confirm valid AAB and 0 remaining signatures.
  const verifiedSanitizedInspection = inspectAabArchive(destinationWorkingAabPath, limits);
  if (
    verifiedSanitizedInspection.signatureSets.length !== 0 ||
    verifiedSanitizedInspection.customSigEntries.length !== 0 ||
    verifiedSanitizedInspection.allSignatureEntryNames.length !== 0
  ) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Sanitized AAB still contains unexpected signature entries (${verifiedSanitizedInspection.allSignatureEntryNames.join(", ")}).`
    );
  }
  const expectedRemainingCount = inspection.entryCount - inspection.allSignatureEntryNames.length;
  if (verifiedSanitizedInspection.entryCount !== expectedRemainingCount) {
    throw new ArchiveSecurityError(
      "REL_ARCHIVE_CORRUPT_OR_UNSAFE",
      `Sanitized AAB entry count mismatch (expected ${expectedRemainingCount}, actual ${verifiedSanitizedInspection.entryCount}).`
    );
  }

  return {
    outputPath: destinationWorkingAabPath,
    removedSignatureEntries: inspection.allSignatureEntryNames,
    manifestNormalized,
    preservedEntryCount: verifiedSanitizedInspection.entryCount,
    verifiedSanitizedInspection
  };
}
