import { createHash, X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isPlaceholderSecretOrValue } from "../config/secrets.js";
import type {
  AndroidAabSignatureAlgorithm,
  VerifiedSignerCertificateInfo
} from "./types.js";

const PLAIN_SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const COLON_SHA256_PATTERN = /^[a-f0-9]{2}(?::[a-f0-9]{2}){31}$/i;
const MAX_CERT_FILE_BYTES = 1024 * 1024;
const PKCS7_SIGNED_DATA_OID_DER = Buffer.from([
  0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02
]);

interface DerElement {
  readonly tag: number;
  readonly headerLength: number;
  readonly contentOffset: number;
  readonly contentLength: number;
  readonly totalLength: number;
  readonly value: Buffer;
  readonly raw: Buffer;
}

function readDerElement(buf: Buffer, offset: number): DerElement {
  if (offset < 0 || offset >= buf.length) {
    throw new Error(`DER buffer out of bounds at offset ${offset}.`);
  }
  const tag = buf[offset]!;
  // Reject high-tag-number form beyond standard PKCS#7 / X.509 tags.
  if ((tag & 0x1f) === 0x1f) {
    throw new Error(`Unsupported high-tag DER element 0x${tag.toString(16)} at offset ${offset}.`);
  }
  if (offset + 1 >= buf.length) {
    throw new Error(`Truncated DER length byte at offset ${offset}.`);
  }
  const lenByte = buf[offset + 1]!;
  if (lenByte === 0x80) {
    throw new Error(`Indefinite-length BER encoding is not allowed at offset ${offset}.`);
  }

  let contentLength = 0;
  let headerLength = 2;
  if ((lenByte & 0x80) === 0) {
    contentLength = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > buf.length) {
      throw new Error(`Invalid DER multi-byte length at offset ${offset}.`);
    }
    for (let i = 0; i < numOctets; i += 1) {
      contentLength = contentLength * 256 + buf[offset + 2 + i]!;
    }
    headerLength = 2 + numOctets;
  }

  const contentOffset = offset + headerLength;
  const totalLength = headerLength + contentLength;
  if (contentOffset + contentLength > buf.length) {
    throw new Error(
      `Truncated DER element at offset ${offset} (declared ${contentLength} bytes, remaining ${buf.length - contentOffset}).`
    );
  }

  return {
    tag,
    headerLength,
    contentOffset,
    contentLength,
    totalLength,
    value: buf.subarray(contentOffset, contentOffset + contentLength),
    raw: buf.subarray(offset, offset + totalLength)
  };
}

function readDerChildren(buf: Buffer): readonly DerElement[] {
  const children: DerElement[] = [];
  let cursor = 0;
  while (cursor < buf.length) {
    const el = readDerElement(buf, cursor);
    children.push(el);
    cursor += el.totalLength;
  }
  return children;
}

function normalizeDerIntegerBytes(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0x00) {
    start += 1;
  }
  return bytes.subarray(start);
}

function extractTbsIssuerAndSerial(certDer: Buffer): {
  readonly issuerDer: Buffer;
  readonly serialBytes: Buffer;
} {
  const certSeq = readDerElement(certDer, 0);
  if (certSeq.tag !== 0x30) {
    throw new Error("X.509 certificate root must be a DER SEQUENCE.");
  }
  const certParts = readDerChildren(certSeq.value);
  const tbs = certParts[0];
  if (tbs === undefined || tbs.tag !== 0x30) {
    throw new Error("X.509 TBSCertificate must be a DER SEQUENCE.");
  }
  const tbsParts = readDerChildren(tbs.value);
  let idx = 0;
  if (tbsParts[idx]?.tag === 0xa0) {
    idx += 1; // Optional explicit [0] version
  }
  const serialEl = tbsParts[idx];
  const sigAlgEl = tbsParts[idx + 1];
  const issuerEl = tbsParts[idx + 2];
  if (
    serialEl === undefined ||
    serialEl.tag !== 0x02 ||
    sigAlgEl === undefined ||
    sigAlgEl.tag !== 0x30 ||
    issuerEl === undefined ||
    issuerEl.tag !== 0x30
  ) {
    throw new Error("Malformed X.509 TBSCertificate serialNumber/issuer fields.");
  }
  return {
    issuerDer: issuerEl.raw,
    serialBytes: normalizeDerIntegerBytes(serialEl.value)
  };
}

function x509ToInfo(
  cert: X509Certificate,
  chainFingerprintsSha256: readonly string[]
): VerifiedSignerCertificateInfo {
  const sha256 = normalizeCertificateSha256(cert.fingerprint256);
  if (sha256 === null) {
    throw new Error("Unable to compute normalized SHA-256 fingerprint from X.509 certificate.");
  }
  let isSelfSigned = false;
  try {
    isSelfSigned = cert.subject === cert.issuer && cert.verify(cert.publicKey);
  } catch {
    isSelfSigned = false;
  }
  return {
    sha256Fingerprint: sha256,
    subject: cert.subject,
    issuer: cert.issuer,
    serialNumber: cert.serialNumber,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
    isSelfSigned,
    chainFingerprintsSha256,
    publicKeyAlgorithm: cert.publicKey.asymmetricKeyType ?? null
  };
}

/**
 * Maps an X.509 certificate's verified asymmetric public key algorithm to the
 * compatible JDK `jarsigner -sigalg` algorithm (V4R-004).
 * Fails closed on unsupported key algorithms (e.g., Ed25519/Ed448/unknown).
 */
export function resolveAabSignatureAlgorithmFromPublicKeyType(
  publicKeyType: string | null | undefined
):
  | { readonly ok: true; readonly algorithm: AndroidAabSignatureAlgorithm }
  | { readonly ok: false; readonly reason: string } {
  const normalized = publicKeyType?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "rsa":
      return { ok: true, algorithm: "SHA256withRSA" };
    case "ec":
      return { ok: true, algorithm: "SHA256withECDSA" };
    case "dsa":
      return { ok: true, algorithm: "SHA256withDSA" };
    default:
      return {
        ok: false,
        reason: `Unsupported AAB signing key algorithm "${publicKeyType ?? "unknown"}"; supported key algorithms for jarsigner AAB signing are RSA (SHA256withRSA), EC (SHA256withECDSA), and DSA (SHA256withDSA).`
      };
  }
}

/**
 * Normalizes a SHA-256 certificate fingerprint (plain 64-hex or colon-separated 32 pairs)
 * into a lowercase 64-character hex string. Returns null on placeholders or malformed inputs.
 */
export function normalizeCertificateSha256(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || isPlaceholderSecretOrValue(trimmed)) {
    return null;
  }
  if (PLAIN_SHA256_PATTERN.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (COLON_SHA256_PATTERN.test(trimmed)) {
    return trimmed.replaceAll(":", "").toLowerCase();
  }
  return null;
}

/**
 * Loads an independently trusted public X.509 certificate (.pem/.crt/.cer/.der)
 * and derives its cryptographic SHA-256 fingerprint via Node.js OpenSSL `X509Certificate`.
 */
export function loadTrustedPublicCertificate(certPath: string): VerifiedSignerCertificateInfo {
  const resolvedPath = resolve(certPath.trim());
  let stat;
  try {
    stat = lstatSync(resolvedPath);
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      throw new Error(`Trusted public certificate file does not exist: "${resolvedPath}".`);
    }
    throw new Error(
      `Failed to inspect trusted public certificate path "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Trusted public certificate path must be a regular non-symlink file: "${resolvedPath}".`);
  }
  if (stat.size <= 0 || stat.size > MAX_CERT_FILE_BYTES) {
    throw new Error(
      `Trusted public certificate file size (${stat.size} bytes) is out of safe bounds (1..${MAX_CERT_FILE_BYTES}).`
    );
  }
  const rawBytes = readFileSync(resolvedPath);
  const cert = new X509Certificate(rawBytes);
  const fp = normalizeCertificateSha256(cert.fingerprint256);
  if (fp === null) {
    throw new Error(`Failed to compute SHA-256 fingerprint for certificate "${resolvedPath}".`);
  }
  return x509ToInfo(cert, [fp]);
}

const OID_SUBJECT_KEY_IDENTIFIER_DER = Buffer.from([0x55, 0x1d, 0x0e]);

function extractSubjectKeyIdentifierHex(certDer: Buffer): string | null {
  try {
    const certSeq = readDerElement(certDer, 0);
    if (certSeq.tag !== 0x30) {
      return null;
    }
    const certParts = readDerChildren(certSeq.value);
    const tbs = certParts[0];
    if (tbs === undefined || tbs.tag !== 0x30) {
      return null;
    }
    const tbsParts = readDerChildren(tbs.value);
    const extWrapper = tbsParts.find((el) => el.tag === 0xa3);
    if (extWrapper === undefined) {
      return null;
    }
    const extSeq = readDerElement(extWrapper.value, 0);
    if (extSeq.tag !== 0x30) {
      return null;
    }
    for (const extEl of readDerChildren(extSeq.value)) {
      if (extEl.tag !== 0x30) {
        continue;
      }
      const extParts = readDerChildren(extEl.value);
      if (extParts.length < 2 || extParts[0]!.tag !== 0x06) {
        continue;
      }
      if (!extParts[0]!.value.equals(OID_SUBJECT_KEY_IDENTIFIER_DER)) {
        continue;
      }
      const extnValueEl = extParts[extParts.length - 1]!;
      if (extnValueEl.tag !== 0x04) {
        continue;
      }
      const keyIdEl = readDerElement(extnValueEl.value, 0);
      if (keyIdEl.tag === 0x04) {
        return keyIdEl.value.toString("hex").toLowerCase();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function extractSpkiSubjectPublicKeyBitString(spkiDer: Buffer): Buffer | null {
  try {
    const spkiSeq = readDerElement(spkiDer, 0);
    if (spkiSeq.tag !== 0x30) {
      return null;
    }
    const spkiParts = readDerChildren(spkiSeq.value);
    const bitStr = spkiParts[1];
    if (bitStr === undefined || bitStr.tag !== 0x03 || bitStr.value.length < 2) {
      return null;
    }
    // Strip leading unused-bits count octet per X.690 / RFC 5280 Section 4.2.1.2
    return bitStr.value.subarray(1);
  } catch {
    return null;
  }
}

export interface Pkcs7InspectionResult {
  readonly signers: readonly VerifiedSignerCertificateInfo[];
  readonly allCertificates: readonly VerifiedSignerCertificateInfo[];
}

/**
 * Parses a DER-encoded PKCS#7 / CMS SignedData block (`META-INF/*.RSA`, `*.DSA`, `*.EC`)
 * and extracts the verified leaf signer certificate(s) and certificate chain using
 * Node.js OpenSSL `X509Certificate`. Rejects malformed DER, unexpected OIDs,
 * unmatched SignerInfo entries, and unrelated stray certificates in the block.
 */
export function inspectPkcs7SignatureBlock(derBytes: Buffer): Pkcs7InspectionResult {
  if (derBytes.length === 0) {
    throw new Error("PKCS#7 signature block is empty.");
  }
  const contentInfo = readDerElement(derBytes, 0);
  if (contentInfo.tag !== 0x30 || contentInfo.totalLength !== derBytes.length) {
    throw new Error("PKCS#7 ContentInfo must be a single exact DER SEQUENCE.");
  }

  const ciParts = readDerChildren(contentInfo.value);
  if (ciParts.length < 2 || ciParts[0]!.tag !== 0x06 || ciParts[1]!.tag !== 0xa0) {
    throw new Error("PKCS#7 ContentInfo is missing SignedData OID or explicit [0] content.");
  }
  if (!ciParts[0]!.value.equals(PKCS7_SIGNED_DATA_OID_DER)) {
    throw new Error("PKCS#7 ContentInfo OID is not id-signedData (1.2.840.113549.1.7.2).");
  }

  const signedDataEl = readDerElement(ciParts[1]!.value, 0);
  if (signedDataEl.tag !== 0x30 || signedDataEl.totalLength !== ciParts[1]!.value.length) {
    throw new Error("PKCS#7 SignedData content must be a DER SEQUENCE.");
  }

  const sdParts = readDerChildren(signedDataEl.value);
  if (sdParts.length < 4) {
    throw new Error("PKCS#7 SignedData has too few elements.");
  }
  if (sdParts[0]!.tag !== 0x02 || sdParts[1]!.tag !== 0x31 || sdParts[2]!.tag !== 0x30) {
    throw new Error("PKCS#7 SignedData header (version, digestAlgorithms, encapContentInfo) is malformed.");
  }

  let certificatesEl: DerElement | undefined;
  let signerInfosEl: DerElement | undefined;

  for (let i = 3; i < sdParts.length; i += 1) {
    const part = sdParts[i]!;
    if (part.tag === 0xa0) {
      certificatesEl = part;
    } else if (part.tag === 0xa1) {
      // Optional CRLs [1] IMPLICIT
    } else if (part.tag === 0x31) {
      signerInfosEl = part;
    } else {
      throw new Error(`Unexpected DER element tag 0x${part.tag.toString(16)} in PKCS#7 SignedData.`);
    }
  }

  if (certificatesEl === undefined) {
    throw new Error("PKCS#7 SignedData contains no embedded X.509 certificates.");
  }
  if (signerInfosEl === undefined) {
    throw new Error("PKCS#7 SignedData contains no SignerInfos SET.");
  }

  const certElements = readDerChildren(certificatesEl.value);
  if (certElements.length === 0) {
    throw new Error("PKCS#7 SignedData certificate set is empty.");
  }

  interface ParsedCertEntry {
    readonly cert: X509Certificate;
    readonly sha256: string;
    readonly issuerDer: Buffer;
    readonly serialBytes: Buffer;
    readonly der: Buffer;
  }

  const parsedCerts: ParsedCertEntry[] = [];
  for (const certEl of certElements) {
    if (certEl.tag !== 0x30) {
      throw new Error(
        `Unexpected non-X.509 certificate tag 0x${certEl.tag.toString(16)} inside PKCS#7 CertificateSet.`
      );
    }
    const cert = new X509Certificate(certEl.raw);
    const sha256 = normalizeCertificateSha256(cert.fingerprint256);
    if (sha256 === null) {
      throw new Error("Failed to compute SHA-256 fingerprint for embedded X.509 certificate.");
    }
    const { issuerDer, serialBytes } = extractTbsIssuerAndSerial(certEl.raw);
    parsedCerts.push({
      cert,
      sha256,
      issuerDer,
      serialBytes,
      der: certEl.raw
    });
  }

  const signerInfoElements = readDerChildren(signerInfosEl.value);
  if (signerInfoElements.length === 0) {
    throw new Error("PKCS#7 SignedData SignerInfos SET is empty.");
  }

  const matchedSigners: VerifiedSignerCertificateInfo[] = [];
  const usedCertFingerprints = new Set<string>();

  for (const siEl of signerInfoElements) {
    if (siEl.tag !== 0x30) {
      throw new Error("PKCS#7 SignerInfo entry must be a DER SEQUENCE.");
    }
    const siParts = readDerChildren(siEl.value);
    if (siParts.length < 3 || siParts[0]!.tag !== 0x02) {
      throw new Error("PKCS#7 SignerInfo is malformed.");
    }
    const sidEl = siParts[1]!;
    let matchedLeaf: ParsedCertEntry | undefined;

    if (sidEl.tag === 0x30) {
      // IssuerAndSerialNumber
      const iasParts = readDerChildren(sidEl.value);
      if (iasParts.length !== 2 || iasParts[0]!.tag !== 0x30 || iasParts[1]!.tag !== 0x02) {
        throw new Error("Malformed SignerIdentifier IssuerAndSerialNumber in PKCS#7 SignerInfo.");
      }
      const targetIssuer = iasParts[0]!.raw;
      const targetSerial = normalizeDerIntegerBytes(iasParts[1]!.value);
      matchedLeaf = parsedCerts.find(
        (c) => c.issuerDer.equals(targetIssuer) && c.serialBytes.equals(targetSerial)
      );
    } else if (sidEl.tag === 0x80) {
      // SubjectKeyIdentifier [0] IMPLICIT OCTET STRING — match against X.509 v3 SKI extension
      // (OID 2.5.29.14) or RFC 5280 Section 4.2.1.2 SubjectPublicKeyInfo SHA-1 hash.
      const targetSkiHex = sidEl.value.toString("hex").toLowerCase();
      matchedLeaf = parsedCerts.find((c) => {
        const keyid = extractSubjectKeyIdentifierHex(c.der);
        if (keyid !== null && keyid === targetSkiHex) {
          return true;
        }
        const spki = c.cert.publicKey.export({ type: "spki", format: "der" });
        const bitString = extractSpkiSubjectPublicKeyBitString(spki);
        if (bitString !== null) {
          const rfc5280Sha1 = createHash("sha1").update(bitString).digest("hex").toLowerCase();
          if (rfc5280Sha1 === targetSkiHex) {
            return true;
          }
        }
        const fullSpkiSha1 = createHash("sha1").update(spki).digest("hex").toLowerCase();
        return fullSpkiSha1 === targetSkiHex;
      });
    } else {
      throw new Error(`Unsupported PKCS#7 SignerIdentifier tag 0x${sidEl.tag.toString(16)}.`);
    }

    if (matchedLeaf === undefined) {
      throw new Error(
        "PKCS#7 SignerInfo does not match any X.509 certificate embedded in the signature block."
      );
    }

    // Build and verify linear certificate chain from leaf upwards.
    const chainFingerprints: string[] = [matchedLeaf.sha256];
    usedCertFingerprints.add(matchedLeaf.sha256);
    let current = matchedLeaf;
    const visitedInChain = new Set<string>([matchedLeaf.sha256]);
    for (let step = 0; step < parsedCerts.length; step += 1) {
      if (current.cert.subject === current.cert.issuer) {
        break;
      }
      const issuerEntry = parsedCerts.find(
        (candidate) =>
          !visitedInChain.has(candidate.sha256) && current.cert.checkIssued(candidate.cert)
      );
      if (issuerEntry === undefined) {
        break;
      }
      visitedInChain.add(issuerEntry.sha256);
      usedCertFingerprints.add(issuerEntry.sha256);
      chainFingerprints.push(issuerEntry.sha256);
      current = issuerEntry;
    }

    matchedSigners.push(x509ToInfo(matchedLeaf.cert, chainFingerprints));
  }

  // Reject unrelated/stray certificates embedded in the PKCS#7 block outside any verified signer chain.
  const strayCerts = parsedCerts.filter((c) => !usedCertFingerprints.has(c.sha256));
  if (strayCerts.length > 0) {
    throw new Error(
      `PKCS#7 signature block contains ${strayCerts.length} unrelated certificate(s) outside the verified signer chain.`
    );
  }

  return {
    signers: matchedSigners,
    allCertificates: parsedCerts.map((c) => x509ToInfo(c.cert, [c.sha256]))
  };
}

function hasAndroidDebugSubjectProfile(subject: string): boolean {
  const normalized = subject.replace(/\r\n/g, "\n");
  const hasCnAndroidDebug = /(?:^|[,\n]\s*)CN\s*=\s*Android Debug(?:\s*$|[,\n])/i.test(normalized);
  const hasOrgAndroid = /(?:^|[,\n]\s*)O\s*=\s*Android(?:\s*$|[,\n])/i.test(normalized);
  return hasCnAndroidDebug && hasOrgAndroid;
}

/**
 * Checks whether a certificate is identified as a known or self-signed Android debug certificate.
 * NOTE: Subject DN alone is NEVER treated as proof of production trust; production trust ALWAYS
 * requires an exact SHA-256 fingerprint match against an independently configured certificate.
 */
export function isAndroidDebugCertificate(
  cert: VerifiedSignerCertificateInfo,
  allowedDebugFingerprintsSha256: ReadonlySet<string>
): boolean {
  if (allowedDebugFingerprintsSha256.has(cert.sha256Fingerprint.toLowerCase())) {
    return true;
  }
  return cert.isSelfSigned && hasAndroidDebugSubjectProfile(cert.subject);
}

/**
 * Evaluates whether an existing single signer on a source AAB is authorized to be stripped
 * and replaced during controlled AAB re-signing (V3R-001 Scenarios 4 & 5).
 */
export function isAuthorizedReplaceableSourceDebugSigner(input: {
  readonly cert: VerifiedSignerCertificateInfo;
  readonly allowedDebugFingerprintsSha256: ReadonlySet<string>;
  readonly sourceSigningStatus: "unsigned" | "debug_internal" | "production_signed" | undefined;
}): { readonly replaceable: boolean; readonly reason: string } {
  const fp = input.cert.sha256Fingerprint.toLowerCase();

  if (input.allowedDebugFingerprintsSha256.size > 0) {
    if (input.allowedDebugFingerprintsSha256.has(fp)) {
      return {
        replaceable: true,
        reason: `Existing AAB signer matches explicitly configured replaceable debug certificate fingerprint ${fp.slice(0, 12)}....`
      };
    }
    return {
      replaceable: false,
      reason: `Existing AAB signer (${fp}) is not in the configured allowedDebugCertSha256s list; refusing to strip an unexpected third-party signature.`
    };
  }

  // Without an explicit debug fingerprint allowlist, ONLY strip a self-signed Unity/Android
  // debug certificate on an artifact whose persisted signing_status is debug_internal.
  if (input.sourceSigningStatus !== "debug_internal") {
    return {
      replaceable: false,
      reason: `Source artifact signing_status="${String(input.sourceSigningStatus ?? "unknown")}" is not "debug_internal", yet AAB carries existing signature (${fp}); refusing to strip unexpected signature.`
    };
  }

  if (
    input.cert.isSelfSigned &&
    input.cert.chainFingerprintsSha256.length === 1 &&
    hasAndroidDebugSubjectProfile(input.cert.subject)
  ) {
    return {
      replaceable: true,
      reason: `Existing AAB carries a single self-signed Android Debug certificate (${fp.slice(0, 12)}...) matching persisted signing_status="debug_internal".`
    };
  }

  return {
    replaceable: false,
    reason: `Existing AAB signer (${fp}, selfSigned=${String(input.cert.isSelfSigned)}, chainLength=${input.cert.chainFingerprintsSha256.length}) is not a recognized Unity/Android debug signer; refusing to strip an unexpected third-party signature.`
  };
}

export interface ParsedApksignerVerifyResult {
  readonly verified: boolean;
  readonly verifiedSchemes: readonly string[];
  readonly declaredSignerCount: number | null;
  readonly signers: readonly {
    readonly index: number;
    readonly sha256Fingerprint: string;
    readonly dn: string | null;
  }[];
  readonly failureReason: string | null;
}

/**
 * Deterministically parses `apksigner verify --verbose --print-certs` output.
 * Extracts scheme verification booleans, declared signer count, and every signer's
 * SHA-256 certificate digest and DN.
 */
export function parseApksignerVerifyOutput(
  stdout: string,
  stderr: string
): ParsedApksignerVerifyResult {
  const combined = `${stdout}\n${stderr}`.replace(/\r\n/g, "\n");
  if (/DOES NOT VERIFY/i.test(combined)) {
    return {
      verified: false,
      verifiedSchemes: [],
      declaredSignerCount: null,
      signers: [],
      failureReason: "apksigner reported DOES NOT VERIFY."
    };
  }

  const lines = combined.split("\n").map((l) => l.trim());
  const verifiedSchemes: string[] = [];
  let sawVerifiesLine = false;
  let declaredSignerCount: number | null = null;

  const shaByIndex = new Map<number, string>();
  const dnByIndex = new Map<number, string>();

  for (const line of lines) {
    if (line === "Verifies") {
      sawVerifiesLine = true;
      continue;
    }

    const schemeMatch = /^Verified using (v\d+) scheme[^:]*:\s*(true|false)$/i.exec(line);
    if (schemeMatch !== null && schemeMatch[2]!.toLowerCase() === "true") {
      verifiedSchemes.push(schemeMatch[1]!.toLowerCase());
      continue;
    }

    const countMatch = /^Number of signers:\s*(\d+)$/i.exec(line);
    if (countMatch !== null) {
      declaredSignerCount = Number.parseInt(countMatch[1]!, 10);
      continue;
    }

    const shaMatch = /^Signer #(\d+) certificate SHA-256 digest:\s*([0-9a-f:]+)$/i.exec(line);
    if (shaMatch !== null) {
      const idx = Number.parseInt(shaMatch[1]!, 10);
      const norm = normalizeCertificateSha256(shaMatch[2]!);
      if (norm !== null) {
        shaByIndex.set(idx, norm);
      }
      continue;
    }

    const dnMatch = /^Signer #(\d+) certificate DN:\s*(.+)$/i.exec(line);
    if (dnMatch !== null) {
      const idx = Number.parseInt(dnMatch[1]!, 10);
      dnByIndex.set(idx, dnMatch[2]!.trim());
    }
  }

  const sortedIndices = [...shaByIndex.keys()].sort((a, b) => a - b);
  const signers = sortedIndices.map((index) => ({
    index,
    sha256Fingerprint: shaByIndex.get(index)!,
    dn: dnByIndex.get(index) ?? null
  }));

  if (!sawVerifiesLine && verifiedSchemes.length === 0) {
    return {
      verified: false,
      verifiedSchemes,
      declaredSignerCount,
      signers,
      failureReason: "apksigner verify output did not confirm signature verification."
    };
  }

  if (signers.length === 0) {
    return {
      verified: false,
      verifiedSchemes,
      declaredSignerCount,
      signers,
      failureReason: "apksigner verify --print-certs did not emit any signer SHA-256 certificate digest."
    };
  }

  if (declaredSignerCount !== null && declaredSignerCount !== signers.length) {
    return {
      verified: false,
      verifiedSchemes,
      declaredSignerCount,
      signers,
      failureReason: `apksigner verify declared ${declaredSignerCount} signer(s) but printed ${signers.length} certificate digest(s).`
    };
  }

  return {
    verified: true,
    verifiedSchemes,
    declaredSignerCount,
    signers,
    failureReason: null
  };
}

export interface ParsedJarsignerVerifyResult {
  readonly verified: boolean;
  readonly distinctSignerDns: readonly string[];
  readonly hasUnsignedEntries: boolean;
  readonly failureReason: string | null;
}

/**
 * Deterministically inspects `jarsigner -verify -strict -verbose -certs` stdout/stderr.
 * Does NOT treat jarsigner output alone as sufficient signer identity proof — callers MUST
 * pair this with cryptographic X.509 SHA-256 fingerprint verification.
 */
export function parseJarsignerVerifyOutput(
  stdout: string,
  stderr: string
): ParsedJarsignerVerifyResult {
  const combined = `${stdout}\n${stderr}`.replace(/\r\n/g, "\n");
  const lines = combined.split("\n");

  const hasJarVerified = lines.some((l) => /^jar verified\./i.test(l.trim()));
  const hasUnsigned =
    /jar is unsigned/i.test(combined) ||
    lines.some((l) => /^\s*u\s+\d+\s+/.test(l)) ||
    /with unsigned entries/i.test(combined);

  const signerDns = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.trim() === ">>> Signer") {
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j += 1) {
        const candidate = lines[j]!.trim();
        if (candidate.startsWith("X.509,")) {
          signerDns.add(candidate.slice("X.509,".length).trim());
          break;
        }
        if (candidate.startsWith(">>>")) {
          break;
        }
      }
    }
  }

  if (!hasJarVerified) {
    return {
      verified: false,
      distinctSignerDns: [...signerDns],
      hasUnsignedEntries: hasUnsigned,
      failureReason: 'jarsigner -verify -strict output did not contain "jar verified.".'
    };
  }
  if (hasUnsigned) {
    return {
      verified: false,
      distinctSignerDns: [...signerDns],
      hasUnsignedEntries: true,
      failureReason: "jarsigner -verify reported unsigned entries in the AAB archive."
    };
  }
  if (/contains entries whose certificate chain is invalid|signature does not verify|SecurityException/i.test(combined)) {
    return {
      verified: false,
      distinctSignerDns: [...signerDns],
      hasUnsignedEntries: false,
      failureReason: "jarsigner -verify reported a signature or certificate verification error."
    };
  }

  return {
    verified: true,
    distinctSignerDns: [...signerDns],
    hasUnsignedEntries: false,
    failureReason: null
  };
}

/**
 * Parses `keytool -printcert -rfc -jarfile <archive>` output into per-signer leaf certificates.
 */
export function parseKeytoolPrintcertJarfileOutput(
  stdout: string
): readonly VerifiedSignerCertificateInfo[] {
  const normalized = stdout.replace(/\r\n/g, "\n");
  if (/Not a signed jar file/i.test(normalized)) {
    return [];
  }

  const signerBlocks = normalized.split(/(?=^Signer #\d+:)/m).filter((b) => /^Signer #\d+:/m.test(b));
  const pemPattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

  const results: VerifiedSignerCertificateInfo[] = [];
  if (signerBlocks.length > 0) {
    for (const block of signerBlocks) {
      const pems = block.match(pemPattern) ?? [];
      if (pems.length === 0) {
        throw new Error("keytool signer section contained no PEM certificate.");
      }
      const chainFingerprints: string[] = [];
      let leafCert: X509Certificate | undefined;
      for (const pem of pems) {
        const cert = new X509Certificate(pem);
        const fp = normalizeCertificateSha256(cert.fingerprint256);
        if (fp === null) {
          throw new Error("Failed to normalize keytool certificate SHA-256 fingerprint.");
        }
        chainFingerprints.push(fp);
        if (leafCert === undefined) {
          leafCert = cert;
        }
      }
      results.push(x509ToInfo(leafCert!, chainFingerprints));
    }
    return results;
  }

  // Fallback if keytool output had PEM blocks without "Signer #N:" headings.
  const fallbackPems = normalized.match(pemPattern) ?? [];
  if (fallbackPems.length > 0) {
    const chainFingerprints: string[] = [];
    let leafCert: X509Certificate | undefined;
    for (const pem of fallbackPems) {
      const cert = new X509Certificate(pem);
      const fp = normalizeCertificateSha256(cert.fingerprint256);
      if (fp === null) {
        throw new Error("Failed to normalize keytool certificate SHA-256 fingerprint.");
      }
      chainFingerprints.push(fp);
      if (leafCert === undefined) {
        leafCert = cert;
      }
    }
    results.push(x509ToInfo(leafCert!, chainFingerprints));
  }

  return results;
}
