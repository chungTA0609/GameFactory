import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssetManifestItem } from "@game-factory/contracts";
import { inspectRelativePathInCanonicalRoot } from "@game-factory/integration-unity";
import { AssetPipelineError } from "./errors.js";
import type {
  AcquiredRawAsset,
  AssetApiUsageExecutionStatus,
  AssetExternalApiAttemptEvent,
  AssetGenerationProviderAdapter,
  AssetSecretResolver,
  DnsLookupFn,
  LocalAssetPackConfig,
  ProceduralAssetGeneratorAdapter,
  RemoteAssetSourcePolicy
} from "./types.js";
import { DEFAULT_MAX_ASSET_BYTES, validateAssetBytesAndHash } from "./validation.js";

const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;
const DEFAULT_REMOTE_MAX_REDIRECTS = 3;
const DEFAULT_REMOTE_MAX_RETRIES = 2;
const DEFAULT_REMOTE_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_PROVIDER_TIMEOUT_MS = 60_000;

const REJECTED_REMOTE_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "application/javascript",
  "text/javascript",
  "application/x-sh",
  "application/x-msdownload",
  "application/x-dosexec",
  "application/zip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-7z-compressed"
];

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 192 && b === 0) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateOrBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().split("%")[0] ?? "";
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("fe80:") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
    return true; // Link-local fe80::/10
  }
  if (ip.startsWith("fc") || ip.startsWith("fd")) {
    return true; // Unique local fc00::/7
  }
  if (ip.startsWith("ff")) {
    return true; // Multicast
  }
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4Mapped !== null) {
    return isPrivateOrBlockedIpv4(v4Mapped[1]!);
  }
  return false;
}

export function isPrivateOrLocalIpAddress(address: string): boolean {
  const clean = address.trim().replace(/^\[/, "").replace(/\]$/, "");
  const family = isIP(clean);
  if (family === 4) {
    return isPrivateOrBlockedIpv4(clean);
  }
  if (family === 6) {
    return isPrivateOrBlockedIpv6(clean);
  }
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (
    lower.length === 0 ||
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "metadata.google.internal"
  ) {
    return true;
  }
  const stripped = lower.replace(/^\[/, "").replace(/\]$/, "");
  if (isIP(stripped) !== 0) {
    return isPrivateOrLocalIpAddress(stripped);
  }
  return false;
}

async function defaultDnsLookup(hostname: string): Promise<readonly { address: string; family: number }[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (headerValue === null) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

async function sleepWithAbort(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (abortSignal?.aborted === true) {
    throw new AssetPipelineError("ASSET_LEASE_LOST", "BLOCKED", "Asset acquisition aborted.");
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(
        new AssetPipelineError("ASSET_LEASE_LOST", "BLOCKED", "Asset acquisition aborted while awaiting retry.")
      );
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function validateRemoteUrlAgainstPolicy(
  rawUrl: string,
  policy: RemoteAssetSourcePolicy,
  assetId: string
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AssetPipelineError(
      "ASSET_SOURCE_UNSUPPORTED",
      "FAIL",
      `Asset "${assetId}" has invalid remote URL "${rawUrl}".`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new AssetPipelineError(
      "ASSET_SOURCE_UNSUPPORTED",
      "FAIL",
      `Asset "${assetId}" remote URL must not contain embedded credentials.`,
      { details: { assetId } }
    );
  }

  const allowHttpsOnly = policy.allowHttpsOnly ?? true;
  if (allowHttpsOnly && parsed.protocol !== "https:") {
    throw new AssetPipelineError(
      "ASSET_SSRF_BLOCKED",
      "BLOCKED",
      `Asset "${assetId}" remote URL protocol "${parsed.protocol}" is forbidden; HTTPS is required.`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }
  if (!allowHttpsOnly && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AssetPipelineError(
      "ASSET_SSRF_BLOCKED",
      "BLOCKED",
      `Asset "${assetId}" remote URL protocol "${parsed.protocol}" is forbidden.`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }

  // Fail closed unless an explicit trusted origin or hostname allowlist is configured.
  const allowedOrigins = (policy.allowedOrigins ?? []).map((o) => o.trim().toLowerCase().replace(/\/+$/, ""));
  const allowedHosts = (policy.allowedHosts ?? []).map((h) => h.trim().toLowerCase());
  if (allowedOrigins.length === 0 && allowedHosts.length === 0) {
    throw new AssetPipelineError(
      "ASSET_PROVIDER_UNAVAILABLE",
      "BLOCKED",
      `Remote asset retrieval for "${assetId}" is blocked because no trusted remotePolicy.allowedOrigins or remotePolicy.allowedHosts are configured.`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }

  const originLower = parsed.origin.toLowerCase();
  const hostLower = parsed.hostname.toLowerCase();
  const originAllowed = allowedOrigins.includes(originLower);
  const hostAllowed = allowedHosts.includes(hostLower);
  if (!originAllowed && !hostAllowed) {
    throw new AssetPipelineError(
      "ASSET_SSRF_BLOCKED",
      "BLOCKED",
      `Remote asset URL origin "${parsed.origin}" for "${assetId}" is not in the configured trusted source allowlist.`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }

  if (isBlockedHostname(parsed.hostname)) {
    throw new AssetPipelineError(
      "ASSET_SSRF_BLOCKED",
      "BLOCKED",
      `Remote asset URL host "${parsed.hostname}" for "${assetId}" targets a local or private network address.`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }

  const lookupFn: DnsLookupFn = policy.dnsLookupImpl ?? defaultDnsLookup;
  let resolvedAddrs: readonly { address: string; family: number }[];
  try {
    resolvedAddrs = await lookupFn(parsed.hostname);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "DNS lookup failed";
    throw new AssetPipelineError(
      "ASSET_DOWNLOAD_FAILED",
      "FAIL",
      `DNS lookup failed for remote asset host "${parsed.hostname}": ${detail}`,
      { retryable: true, details: { assetId, sourceUri: rawUrl } }
    );
  }

  if (resolvedAddrs.length === 0) {
    throw new AssetPipelineError(
      "ASSET_SSRF_BLOCKED",
      "BLOCKED",
      `DNS lookup returned zero addresses for "${parsed.hostname}".`,
      { details: { assetId, sourceUri: rawUrl } }
    );
  }

  for (const entry of resolvedAddrs) {
    if (isPrivateOrLocalIpAddress(entry.address)) {
      throw new AssetPipelineError(
        "ASSET_SSRF_BLOCKED",
        "BLOCKED",
        `Remote asset host "${parsed.hostname}" resolved to blocked private/local IP "${entry.address}".`,
        { details: { assetId, sourceUri: rawUrl } }
      );
    }
  }

  return parsed;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  assetId: string
): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
    const declaredSize = Number.parseInt(contentLengthHeader.trim(), 10);
    if (declaredSize > maxBytes) {
      throw new AssetPipelineError(
        "ASSET_SIZE_EXCEEDED",
        "FAIL",
        `Remote response for "${assetId}" declared Content-Length ${declaredSize} bytes exceeding limit ${maxBytes}.`,
        { details: { assetId } }
      );
    }
  }

  if (response.body === null) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new AssetPipelineError(
        "ASSET_SIZE_EXCEEDED",
        "FAIL",
        `Remote response for "${assetId}" exceeded max size ${maxBytes} bytes.`,
        { details: { assetId } }
      );
    }
    return new Uint8Array(ab);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new AssetPipelineError(
            "ASSET_SIZE_EXCEEDED",
            "FAIL",
            `Remote asset download for "${assetId}" exceeded max allowed size (${maxBytes} bytes).`,
            { details: { assetId } }
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function readLocalFileInsideCanonicalRoot(
  canonicalRoot: string,
  candidateUri: string,
  assetId: string
): { readonly found: true; readonly canonicalPath: string; readonly bytes: Uint8Array } | { readonly found: false } {
  const trimmed = candidateUri.trim();
  let candidateRel: string;

  if (trimmed.toLowerCase().startsWith("file://")) {
    let filePath: string;
    try {
      filePath = fileURLToPath(trimmed);
    } catch {
      throw new AssetPipelineError(
        "ASSET_SOURCE_UNSUPPORTED",
        "FAIL",
        `Malformed file:// URI "${candidateUri}" for asset "${assetId}".`,
        { details: { assetId, sourceUri: candidateUri } }
      );
    }
    const rel = relative(canonicalRoot, resolve(filePath));
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { found: false };
    }
    candidateRel = rel;
  } else if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    const rel = relative(canonicalRoot, resolve(trimmed));
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { found: false };
    }
    candidateRel = rel;
  } else {
    candidateRel = trimmed;
  }

  const normalizedRel = candidateRel.replaceAll("\\", "/").replace(/^\.\//, "");
  const inspection = inspectRelativePathInCanonicalRoot(canonicalRoot, normalizedRel);
  if (!inspection.safe) {
    throw new AssetPipelineError(
      "ASSET_PATH_OUT_OF_SCOPE",
      "FAIL",
      `Refused unsafe local asset source "${candidateUri}" for "${assetId}": ${inspection.reason ?? "symlink or path escape"}`,
      { details: { assetId, sourceUri: candidateUri } }
    );
  }
  if (!inspection.exists || inspection.leafKind !== "file" || inspection.canonicalPath === null) {
    return { found: false };
  }

  const bytes = readFileSync(inspection.canonicalPath);
  return { found: true, canonicalPath: inspection.canonicalPath, bytes };
}

function canonicalizeAuthorizedRoots(roots: readonly string[]): readonly string[] {
  const result: string[] = [];
  for (const rawRoot of roots) {
    const resolved = resolve(rawRoot);
    if (!existsSync(resolved)) {
      continue;
    }
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AssetPipelineError(
        "ASSET_CONFIG_INVALID",
        "BLOCKED",
        `Configured local asset pack root "${resolved}" must be a real non-symlink directory.`
      );
    }
    result.push(realpathSync.native(resolved));
  }
  return result;
}

function isAbortSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function extractProviderRequestId(headers: Headers): string | null {
  const candidates = [
    "x-request-id",
    "request-id",
    "x-amzn-requestid",
    "x-correlation-id",
    "cf-ray"
  ];
  for (const name of candidates) {
    const val = headers.get(name)?.trim();
    if (val !== undefined && val.length > 0) {
      return val;
    }
  }
  return null;
}

export interface AssetSourceAcquisitionContext {
  readonly projectId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly canonicalUnityProjectRoot: string;
  readonly asset: AssetManifestItem;
  readonly abortSignal?: AbortSignal;
  /**
   * Optional per-external-attempt telemetry hook invoked for EVERY actual outbound
   * generation-provider or remote HTTP call attempt (including retries) before post-call
   * local validation/caching/staging (V2R-005).
   */
  readonly onExternalApiAttempt?: (
    event: AssetExternalApiAttemptEvent
  ) => Promise<void> | void;
}

/**
 * Deterministic zero-LLM asset source resolver supporting all approved P0-03
 * `ASSET_SOURCE_KINDS`: `reuse_existing`, `local_copy`, `script_api`, and `procedural_script`.
 */
export class AssetSourceResolver {
  readonly #localPacks: LocalAssetPackConfig | undefined;
  readonly #remotePolicy: RemoteAssetSourcePolicy | undefined;
  readonly #secretResolver: AssetSecretResolver | undefined;
  readonly #generationProviders: ReadonlyMap<string, AssetGenerationProviderAdapter>;
  readonly #proceduralGenerators: ReadonlyMap<string, ProceduralAssetGeneratorAdapter>;
  readonly #maxAssetBytes: number;
  readonly #providerTimeoutMs: number;

  public constructor(options: {
    readonly localPacks?: LocalAssetPackConfig;
    readonly remotePolicy?: RemoteAssetSourcePolicy;
    readonly secretResolver?: AssetSecretResolver;
    readonly generationProviders?: readonly AssetGenerationProviderAdapter[];
    readonly proceduralGenerators?: readonly ProceduralAssetGeneratorAdapter[];
    readonly maxAssetBytes?: number;
    readonly providerTimeoutMs?: number;
  }) {
    this.#localPacks = options.localPacks;
    this.#remotePolicy = options.remotePolicy;
    this.#secretResolver = options.secretResolver;
    this.#maxAssetBytes =
      options.maxAssetBytes ?? options.localPacks?.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES;
    this.#providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;

    const genMap = new Map<string, AssetGenerationProviderAdapter>();
    for (const provider of options.generationProviders ?? []) {
      genMap.set(provider.providerName.trim().toLowerCase(), provider);
    }
    this.#generationProviders = genMap;

    const procMap = new Map<string, ProceduralAssetGeneratorAdapter>();
    for (const generator of options.proceduralGenerators ?? []) {
      procMap.set(generator.generatorName.trim().toLowerCase(), generator);
    }
    this.#proceduralGenerators = procMap;
  }

  public async acquireRawAsset(ctx: AssetSourceAcquisitionContext): Promise<AcquiredRawAsset> {
    if (ctx.abortSignal?.aborted === true) {
      throw new AssetPipelineError(
        "ASSET_LEASE_LOST",
        "BLOCKED",
        `Acquisition of asset "${ctx.asset.id}" aborted before start.`,
        { details: { assetId: ctx.asset.id } }
      );
    }

    switch (ctx.asset.source.kind) {
      case "reuse_existing":
        return this.#acquireReuseExisting(ctx);
      case "local_copy":
        return this.#acquireLocalCopy(ctx);
      case "script_api":
        return this.#acquireScriptApi(ctx);
      case "procedural_script":
        return this.#acquireProceduralScript(ctx);
    }
  }

  #acquireReuseExisting(ctx: AssetSourceAcquisitionContext): AcquiredRawAsset {
    const candidateUri = ctx.asset.source.uri ?? ctx.asset.target_path;

    // 1. Check inside the canonical Unity project first.
    const inProject = readLocalFileInsideCanonicalRoot(
      ctx.canonicalUnityProjectRoot,
      candidateUri,
      ctx.asset.id
    );
    if (inProject.found) {
      const validated = validateAssetBytesAndHash({
        asset: ctx.asset,
        bytes: inProject.bytes,
        maxAssetBytes: this.#maxAssetBytes
      });
      return {
        assetId: ctx.asset.id,
        bytes: inProject.bytes,
        sha256: validated.sha256,
        byteLength: validated.byteLength,
        detectedContentKind: validated.detectedContentKind,
        sourceKind: "reuse_existing",
        sourceReference: inProject.canonicalPath,
        provider: ctx.asset.source.provider ?? null,
        providerMetadata: { reusedFrom: "unity_project" },
        providerCost: null,
        acquiredAtUtc: new Date().toISOString()
      };
    }

    // 2. Check configured read-only local asset pack roots.
    const packRoots = canonicalizeAuthorizedRoots(this.#localPacks?.packRoots ?? []);
    for (const root of packRoots) {
      const inPack = readLocalFileInsideCanonicalRoot(root, candidateUri, ctx.asset.id);
      if (inPack.found) {
        const validated = validateAssetBytesAndHash({
          asset: ctx.asset,
          bytes: inPack.bytes,
          maxAssetBytes: this.#maxAssetBytes
        });
        return {
          assetId: ctx.asset.id,
          bytes: inPack.bytes,
          sha256: validated.sha256,
          byteLength: validated.byteLength,
          detectedContentKind: validated.detectedContentKind,
          sourceKind: "reuse_existing",
          sourceReference: inPack.canonicalPath,
          provider: ctx.asset.source.provider ?? null,
          providerMetadata: { reusedFrom: "local_asset_pack", packRoot: root },
          providerCost: null,
          acquiredAtUtc: new Date().toISOString()
        };
      }
    }

    throw new AssetPipelineError(
      "ASSET_SOURCE_MISSING",
      "BLOCKED",
      `Existing asset "${ctx.asset.id}" ("${candidateUri}") was not found in Unity project "${ctx.canonicalUnityProjectRoot}" or any configured local asset pack root.`,
      { details: { assetId: ctx.asset.id, sourceUri: candidateUri, targetPath: ctx.asset.target_path } }
    );
  }

  #acquireLocalCopy(ctx: AssetSourceAcquisitionContext): AcquiredRawAsset {
    const uri = ctx.asset.source.uri;
    if (uri === undefined || uri.trim().length === 0) {
      throw new AssetPipelineError(
        "ASSET_SOURCE_MISSING",
        "FAIL",
        `Asset "${ctx.asset.id}" with source.kind="local_copy" requires a non-empty source.uri.`,
        { details: { assetId: ctx.asset.id } }
      );
    }

    const packRoots = canonicalizeAuthorizedRoots(this.#localPacks?.packRoots ?? []);
    if (packRoots.length === 0) {
      throw new AssetPipelineError(
        "ASSET_PROVIDER_UNAVAILABLE",
        "BLOCKED",
        `Asset "${ctx.asset.id}" requires local_copy from "${uri}", but no localPacks.packRoots are configured.`,
        { details: { assetId: ctx.asset.id, sourceUri: uri } }
      );
    }

    for (const root of packRoots) {
      const found = readLocalFileInsideCanonicalRoot(root, uri, ctx.asset.id);
      if (found.found) {
        const validated = validateAssetBytesAndHash({
          asset: ctx.asset,
          bytes: found.bytes,
          maxAssetBytes: this.#maxAssetBytes
        });
        return {
          assetId: ctx.asset.id,
          bytes: found.bytes,
          sha256: validated.sha256,
          byteLength: validated.byteLength,
          detectedContentKind: validated.detectedContentKind,
          sourceKind: "local_copy",
          sourceReference: found.canonicalPath,
          provider: ctx.asset.source.provider ?? null,
          providerMetadata: { packRoot: root },
          providerCost: null,
          acquiredAtUtc: new Date().toISOString()
        };
      }
    }

    throw new AssetPipelineError(
      "ASSET_SOURCE_MISSING",
      "BLOCKED",
      `Local source file "${uri}" for asset "${ctx.asset.id}" was not found inside any configured authorized local asset pack root.`,
      { details: { assetId: ctx.asset.id, sourceUri: uri } }
    );
  }

  async #acquireScriptApi(ctx: AssetSourceAcquisitionContext): Promise<AcquiredRawAsset> {
    const providerKey = ctx.asset.source.provider?.trim().toLowerCase();

    // 1. Explicitly registered zero-LLM asset generation provider adapter.
    if (providerKey !== undefined && providerKey.length > 0) {
      const adapter = this.#generationProviders.get(providerKey);
      if (adapter !== undefined) {
        const idempotencyKey = `${ctx.projectId}:${ctx.specRevisionId}:${ctx.asset.id}:${ctx.snapshotHash.slice(0, 16)}`;
        const maxAttempts = adapter.supportsIdempotentRetry === true ? 2 : 1;

        let lastError: unknown;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (ctx.abortSignal?.aborted === true) {
            throw new AssetPipelineError(
              "ASSET_LEASE_LOST",
              "BLOCKED",
              `Asset generation aborted before external provider attempt #${attempt} for "${ctx.asset.id}".`,
              { details: { assetId: ctx.asset.id, provider: adapter.providerName } }
            );
          }

          const callStartMs = Date.now();
          let providerResponseReceived = false;
          try {
            const response = await adapter.generateAsset({
              projectId: ctx.projectId,
              featureId: ctx.featureId,
              specRevisionId: ctx.specRevisionId,
              specRevision: ctx.specRevision,
              snapshotHash: ctx.snapshotHash,
              asset: ctx.asset,
              idempotencyKey,
              timeoutMs: this.#providerTimeoutMs,
              maxBytes: this.#maxAssetBytes,
              ...(ctx.abortSignal !== undefined ? { abortSignal: ctx.abortSignal } : {}),
              ...(this.#secretResolver !== undefined ? { secretResolver: this.#secretResolver } : {})
            });
            providerResponseReceived = true;

            const callDurationMs = Math.max(0, Date.now() - callStartMs);
            const operationId =
              response.requestId ??
              (typeof response.providerMetadata["operationId"] === "string"
                ? response.providerMetadata["operationId"]
                : null);

            // Emit telemetry immediately upon external provider response BEFORE local validation
            // so a downstream validation/staging error never duplicates or erases the paid call.
            if (ctx.onExternalApiAttempt !== undefined) {
              await ctx.onExternalApiAttempt({
                callIndex: attempt,
                assetId: ctx.asset.id,
                provider: response.cost?.billedProvider ?? adapter.providerName,
                executionStatus: "succeeded",
                estimatedCostUsd: response.cost?.reportedUsd ?? null,
                durationMs: callDurationMs,
                providerOperationId: operationId,
                errorCode: null
              });
            }

            const validated = validateAssetBytesAndHash({
              asset: ctx.asset,
              bytes: response.bytes,
              maxAssetBytes: this.#maxAssetBytes
            });

            return {
              assetId: ctx.asset.id,
              bytes: response.bytes,
              sha256: validated.sha256,
              byteLength: validated.byteLength,
              detectedContentKind: validated.detectedContentKind,
              sourceKind: "script_api",
              sourceReference: response.sourceReference,
              provider: adapter.providerName,
              providerMetadata: {
                ...response.providerMetadata,
                ...(response.requestId !== null ? { requestId: response.requestId } : {}),
                ...(response.mimeType !== null ? { mimeType: response.mimeType } : {})
              },
              providerCost: response.cost ?? null,
              acquiredAtUtc: new Date().toISOString()
            };
          } catch (error) {
            if (!providerResponseReceived && ctx.onExternalApiAttempt !== undefined) {
              const callDurationMs = Math.max(0, Date.now() - callStartMs);
              let executionStatus: AssetApiUsageExecutionStatus = "unknown_billing";
              let errorCode: AssetExternalApiAttemptEvent["errorCode"] = "ASSET_PROVIDER_UNAVAILABLE";
              let httpStatus: number | null = null;
              if (error instanceof AssetPipelineError) {
                errorCode = error.code;
                httpStatus = error.details.httpStatus ?? null;
                if (
                  error.code === "ASSET_SSRF_BLOCKED" ||
                  error.code === "ASSET_LICENSE_METADATA_MISSING" ||
                  error.code === "ASSET_CONFIG_INVALID" ||
                  error.code === "ASSET_MANIFEST_INVALID"
                ) {
                  executionStatus = "policy_rejected";
                } else if (error.code === "ASSET_RATE_LIMITED") {
                  executionStatus = "failed_billable";
                } else if (httpStatus !== null && httpStatus >= 400 && httpStatus <= 599) {
                  executionStatus = "failed_billable";
                } else {
                  // Mid-flight timeout, abort, or transport failure after request dispatch preserves unknown billing.
                  executionStatus = "unknown_billing";
                }
              }
              await ctx.onExternalApiAttempt({
                callIndex: attempt,
                assetId: ctx.asset.id,
                provider: adapter.providerName,
                executionStatus,
                estimatedCostUsd: null,
                durationMs: callDurationMs,
                providerOperationId: null,
                httpStatus,
                errorCode
              });
            }

            lastError = error;
            if (
              error instanceof AssetPipelineError &&
              error.retryable &&
              attempt < maxAttempts
            ) {
              const waitMs = Math.min(error.details.retryAfterMs ?? 1000, 10_000);
              await sleepWithAbort(waitMs, ctx.abortSignal);
              continue;
            }
            break;
          }
        }

        if (lastError instanceof AssetPipelineError) {
          throw lastError;
        }
        const detail = lastError instanceof Error ? lastError.message : "provider error";
        throw new AssetPipelineError(
          "ASSET_PROVIDER_UNAVAILABLE",
          "FAIL",
          `Configured asset provider "${adapter.providerName}" failed for "${ctx.asset.id}": ${detail}`,
          { details: { assetId: ctx.asset.id, provider: adapter.providerName } }
        );
      }
    }

    // 2. Configured trusted remote HTTP(S) retrieval when source.uri is an HTTP(S) URL.
    const uri = ctx.asset.source.uri?.trim();
    if (uri !== undefined && /^https?:\/\//i.test(uri)) {
      return this.#downloadRemoteAsset(ctx, uri);
    }

    throw new AssetPipelineError(
      "ASSET_PROVIDER_UNAVAILABLE",
      "BLOCKED",
      `Asset "${ctx.asset.id}" requires script_api provider "${ctx.asset.source.provider ?? "<unset>"}" which is not configured or unavailable.`,
      {
        details: {
          assetId: ctx.asset.id,
          ...(ctx.asset.source.provider !== undefined ? { provider: ctx.asset.source.provider } : {}),
          ...(uri !== undefined ? { sourceUri: uri } : {})
        }
      }
    );
  }

  async #downloadRemoteAsset(
    ctx: AssetSourceAcquisitionContext,
    initialUrl: string
  ): Promise<AcquiredRawAsset> {
    const policy = this.#remotePolicy;
    if (policy === undefined) {
      throw new AssetPipelineError(
        "ASSET_PROVIDER_UNAVAILABLE",
        "BLOCKED",
        `Remote asset retrieval for "${ctx.asset.id}" requires an explicit remotePolicy configuration.`,
        { details: { assetId: ctx.asset.id, sourceUri: initialUrl } }
      );
    }

    const fetchFn = policy.fetchImpl ?? fetch;
    const timeoutMs = policy.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
    const maxBytes = Math.min(policy.maxBytes ?? this.#maxAssetBytes, this.#maxAssetBytes);
    const maxRedirects = policy.maxRedirects ?? DEFAULT_REMOTE_MAX_REDIRECTS;
    const maxRetries = policy.maxRetries ?? DEFAULT_REMOTE_MAX_RETRIES;
    const retryBaseDelayMs = policy.retryBaseDelayMs ?? DEFAULT_REMOTE_RETRY_BASE_DELAY_MS;

    let lastError: AssetPipelineError | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (isAbortSignalAborted(ctx.abortSignal)) {
        throw new AssetPipelineError(
          "ASSET_LEASE_LOST",
          "BLOCKED",
          `Remote asset download aborted before external HTTP attempt #${attempt + 1} for "${ctx.asset.id}".`,
          { details: { assetId: ctx.asset.id, sourceUri: initialUrl } }
        );
      }

      const callIndex = attempt + 1;
      let requestDispatched = false;
      let externalTelemetryEmitted = false;
      let callStartMs = 0;
      let lastHttpStatus: number | null = null;
      let providerOperationId: string | null = null;
      const remoteProviderLabel = ctx.asset.source.provider ?? "remote_http";

      try {
        let currentUrl = initialUrl;
        let finalResponse: Response | undefined;
        let redirectsFollowed = 0;

        for (;;) {
          const validatedUrl = await validateRemoteUrlAgainstPolicy(currentUrl, policy, ctx.asset.id);
          const timeoutSignal = AbortSignal.timeout(timeoutMs);
          const combinedSignal =
            ctx.abortSignal !== undefined
              ? AbortSignal.any([ctx.abortSignal, timeoutSignal])
              : timeoutSignal;

          if (!requestDispatched) {
            requestDispatched = true;
            callStartMs = Date.now();
          }

          const response = await fetchFn(validatedUrl.toString(), {
            method: "GET",
            redirect: "manual",
            signal: combinedSignal
          });
          lastHttpStatus = response.status;
          providerOperationId = extractProviderRequestId(response.headers) ?? providerOperationId;

          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (location === null || location.trim().length === 0) {
              throw new AssetPipelineError(
                "ASSET_DOWNLOAD_FAILED",
                "FAIL",
                `Remote server returned redirect (${response.status}) without Location header for "${ctx.asset.id}".`,
                { details: { assetId: ctx.asset.id, sourceUri: currentUrl, httpStatus: response.status } }
              );
            }
            if (redirectsFollowed >= maxRedirects) {
              throw new AssetPipelineError(
                "ASSET_DOWNLOAD_FAILED",
                "FAIL",
                `Remote download for "${ctx.asset.id}" exceeded maxRedirects (${maxRedirects}).`,
                { details: { assetId: ctx.asset.id, sourceUri: currentUrl } }
              );
            }
            currentUrl = new URL(location, validatedUrl).toString();
            redirectsFollowed += 1;
            continue;
          }

          finalResponse = response;
          break;
        }

        if (finalResponse.status === 429) {
          const retryAfterMs = parseRetryAfterMs(finalResponse.headers.get("retry-after"));
          throw new AssetPipelineError(
            "ASSET_RATE_LIMITED",
            "BLOCKED",
            `Remote source rate-limited download for "${ctx.asset.id}" (HTTP 429).`,
            {
              retryable: true,
              details: {
                assetId: ctx.asset.id,
                sourceUri: currentUrl,
                httpStatus: 429,
                ...(retryAfterMs !== null ? { retryAfterMs } : {})
              }
            }
          );
        }

        if (finalResponse.status >= 500 && finalResponse.status <= 599) {
          throw new AssetPipelineError(
            "ASSET_DOWNLOAD_FAILED",
            "FAIL",
            `Remote server error (HTTP ${finalResponse.status}) while downloading "${ctx.asset.id}".`,
            {
              retryable: true,
              details: { assetId: ctx.asset.id, sourceUri: currentUrl, httpStatus: finalResponse.status }
            }
          );
        }

        if (!finalResponse.ok) {
          throw new AssetPipelineError(
            "ASSET_DOWNLOAD_FAILED",
            "FAIL",
            `Remote download failed for "${ctx.asset.id}" with HTTP ${finalResponse.status}.`,
            {
              retryable: false,
              details: { assetId: ctx.asset.id, sourceUri: currentUrl, httpStatus: finalResponse.status }
            }
          );
        }

        const contentType = (finalResponse.headers.get("content-type") ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (
          contentType.length > 0 &&
          REJECTED_REMOTE_CONTENT_TYPES.some((rejected) => contentType === rejected)
        ) {
          throw new AssetPipelineError(
            "ASSET_CONTENT_INVALID",
            "FAIL",
            `Remote source returned forbidden Content-Type "${contentType}" for asset "${ctx.asset.id}".`,
            { details: { assetId: ctx.asset.id, sourceUri: currentUrl, httpStatus: finalResponse.status } }
          );
        }

        const bytes = await readBoundedResponseBytes(finalResponse, maxBytes, ctx.asset.id);
        const callDurationMs = Math.max(0, Date.now() - callStartMs);
        if (ctx.onExternalApiAttempt !== undefined) {
          externalTelemetryEmitted = true;
          await ctx.onExternalApiAttempt({
            callIndex,
            assetId: ctx.asset.id,
            provider: remoteProviderLabel,
            executionStatus: "succeeded",
            estimatedCostUsd: null,
            durationMs: callDurationMs,
            providerOperationId,
            httpStatus: finalResponse.status,
            errorCode: null
          });
        }

        const validated = validateAssetBytesAndHash({
          asset: ctx.asset,
          bytes,
          maxAssetBytes: maxBytes
        });

        return {
          assetId: ctx.asset.id,
          bytes,
          sha256: validated.sha256,
          byteLength: validated.byteLength,
          detectedContentKind: validated.detectedContentKind,
          sourceKind: "script_api",
          sourceReference: currentUrl,
          provider: remoteProviderLabel,
          providerMetadata: {
            httpStatus: finalResponse.status,
            contentType: contentType || "unspecified",
            redirectsFollowed,
            ...(providerOperationId !== null ? { requestId: providerOperationId } : {})
          },
          providerCost: null,
          acquiredAtUtc: new Date().toISOString()
        };
      } catch (error) {
        if (requestDispatched && !externalTelemetryEmitted && ctx.onExternalApiAttempt !== undefined) {
          externalTelemetryEmitted = true;
          const callDurationMs = Math.max(0, Date.now() - callStartMs);
          let executionStatus: AssetApiUsageExecutionStatus;
          let errorCode: AssetExternalApiAttemptEvent["errorCode"] = "ASSET_DOWNLOAD_FAILED";
          if (error instanceof AssetPipelineError) {
            errorCode = error.code;
            if (error.code === "ASSET_SSRF_BLOCKED") {
              executionStatus = "policy_rejected";
            } else if (lastHttpStatus === null) {
              // Post-send timeout/network disconnect without HTTP response: billing is unknown.
              executionStatus = "unknown_billing";
            } else {
              executionStatus = "failed_billable";
            }
          } else {
            // Post-send timeout, abort, or transport failure preserves unknown_billing semantics.
            executionStatus = "unknown_billing";
            errorCode = isAbortSignalAborted(ctx.abortSignal)
              ? "ASSET_LEASE_LOST"
              : "ASSET_DOWNLOAD_FAILED";
          }
          await ctx.onExternalApiAttempt({
            callIndex,
            assetId: ctx.asset.id,
            provider: remoteProviderLabel,
            executionStatus,
            estimatedCostUsd: null,
            durationMs: callDurationMs,
            providerOperationId,
            httpStatus: lastHttpStatus,
            errorCode
          });
        }

        if (error instanceof AssetPipelineError) {
          lastError = error;
          if (!error.retryable || attempt >= maxRetries) {
            throw error;
          }
          const delay = Math.min(
            error.details.retryAfterMs ?? retryBaseDelayMs * Math.pow(2, attempt),
            15_000
          );
          await sleepWithAbort(delay, ctx.abortSignal);
          continue;
        }

        if (isAbortSignalAborted(ctx.abortSignal)) {
          throw new AssetPipelineError(
            "ASSET_LEASE_LOST",
            "BLOCKED",
            `Remote asset download aborted for "${ctx.asset.id}".`,
            { details: { assetId: ctx.asset.id, sourceUri: initialUrl } }
          );
        }

        const detail = error instanceof Error ? error.message : "network error";
        const wrapped = new AssetPipelineError(
          "ASSET_DOWNLOAD_FAILED",
          "FAIL",
          `Transient network/timeout error downloading "${ctx.asset.id}": ${detail}`,
          { retryable: true, details: { assetId: ctx.asset.id, sourceUri: initialUrl } }
        );
        lastError = wrapped;
        if (attempt >= maxRetries) {
          throw wrapped;
        }
        await sleepWithAbort(Math.min(retryBaseDelayMs * Math.pow(2, attempt), 15_000), ctx.abortSignal);
      }
    }

    throw (
      lastError ??
      new AssetPipelineError(
        "ASSET_DOWNLOAD_FAILED",
        "FAIL",
        `Failed to download remote asset "${ctx.asset.id}".`,
        { details: { assetId: ctx.asset.id, sourceUri: initialUrl } }
      )
    );
  }

  async #acquireProceduralScript(ctx: AssetSourceAcquisitionContext): Promise<AcquiredRawAsset> {
    const key = (ctx.asset.source.provider ?? ctx.asset.source.uri ?? "").trim().toLowerCase();
    const generator = key.length > 0 ? this.#proceduralGenerators.get(key) : undefined;
    if (generator === undefined) {
      throw new AssetPipelineError(
        "ASSET_PROVIDER_UNAVAILABLE",
        "BLOCKED",
        `Asset "${ctx.asset.id}" requires deterministic procedural_script generator "${ctx.asset.source.provider ?? ctx.asset.source.uri ?? "<unset>"}", which is not registered. Arbitrary script execution is forbidden.`,
        { details: { assetId: ctx.asset.id } }
      );
    }

    const response = await generator.generateDeterministicAsset({
      projectId: ctx.projectId,
      featureId: ctx.featureId,
      specRevision: ctx.specRevision,
      asset: ctx.asset,
      ...(ctx.abortSignal !== undefined ? { abortSignal: ctx.abortSignal } : {})
    });

    const validated = validateAssetBytesAndHash({
      asset: ctx.asset,
      bytes: response.bytes,
      maxAssetBytes: this.#maxAssetBytes
    });

    return {
      assetId: ctx.asset.id,
      bytes: response.bytes,
      sha256: validated.sha256,
      byteLength: validated.byteLength,
      detectedContentKind: validated.detectedContentKind,
      sourceKind: "procedural_script",
      sourceReference: response.sourceReference,
      provider: generator.generatorName,
      providerMetadata: response.metadata ?? {},
      providerCost: null,
      acquiredAtUtc: new Date().toISOString()
    };
  }
}
