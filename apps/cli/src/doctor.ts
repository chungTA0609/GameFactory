import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { buildSanitizedSubprocessEnv } from "@game-factory/contracts";
import {
  ChildProcessCommandRunner,
  createPostgresDatabaseFromConfig,
  EnvSecretStore,
  FactoryConfigError,
  formatSecretRef,
  inspectDatabaseRolePosture,
  inspectMigrationStatus,
  loadFactoryConfig,
  RedactedSecret,
  redactSecretsFromText,
  RepositoryError,
  resolveConfiguredSecret,
  resolveDatabaseProfileConnectionInfo,
  resolveDefaultMigrationsDir,
  SecretStoreRegistry,
  UnityBatchmodeCliHook,
  type DatabaseRolePostureReport,
  type FactoryConfig,
  type LoadedFactoryConfig
} from "@game-factory/core";

export type DoctorCheckStatus = "PASS" | "FAIL" | "BLOCKED" | "NOT_VERIFIED";

export interface DoctorCheckResult {
  readonly id: string;
  readonly name: string;
  readonly required: boolean;
  readonly status: DoctorCheckStatus;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly errorCode?: string;
  readonly summary: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
  readonly remediation?: string;
}

export interface DoctorReport {
  readonly overallStatus: "PASS" | "BLOCKED" | "FAIL";
  readonly platform: string;
  readonly nodeVersion: string;
  readonly configPath: string | null;
  readonly checkedAt: string;
  readonly checks: readonly DoctorCheckResult[];
}

export interface StructuredStdioCommand {
  readonly executable: string;
  readonly args?: readonly string[];
}

export interface RunDoctorOptions {
  readonly configPath?: string;
  readonly unityProjectPath?: string;
  readonly unityExecutablePath?: string;
  /** Structured executable + argument array for stdio MCP bridge (preferred over command string). */
  readonly antigravityStdioCommandArgs?: StructuredStdioCommand;
  readonly antigravityStdioCommand?: string;
  readonly migrationsDir?: string;
  readonly mcpTimeoutMs?: number;
  readonly skipDb?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly secretStores?: SecretStoreRegistry;
}

export type ParsedBridgeCommand =
  | {
      readonly ok: true;
      readonly executable: string;
      readonly args: readonly string[];
    }
  | {
      readonly ok: false;
      readonly errorCode:
        | "DOC_MCP_STDIO_COMMAND_EMPTY"
        | "DOC_MCP_STDIO_COMMAND_INVALID"
        | "DOC_MCP_STDIO_COMMAND_UNSAFE"
        | "DOC_MCP_STDIO_COMMAND_MALFORMED";
      readonly reason: string;
    };

const MANDATORY_SCHEMA_MIGRATIONS = [
  "0001_initial_factory_schema",
  "0002_lease_fencing_and_recovery",
  "0003_nullable_usage_metrics",
  "0004_spec_revision_governance",
  "0005_artifacts_and_release_gates",
  "0006_scoped_leases_and_release_integrity",
  "0007_release_signing_chain_integrity",
  "0008_restore_release_integrity_error_semantics",
  "0009_spec_revision_source_baselines"
] as const;

const MCP_SUPPORTED_PROTOCOL_VERSION = "2024-11-05";
const MCP_CLIENT_INFO = { name: "game-factory-doctor", version: "0.1.0" } as const;
const DEFAULT_MCP_TIMEOUT_MS = 10_000;
const MAX_MCP_TIMEOUT_MS = 60_000;
const MAX_MCP_HTTP_BODY_BYTES = 1 * 1024 * 1024;
const MAX_MCP_STDOUT_BYTES = 1 * 1024 * 1024;
const MAX_MCP_STDERR_BYTES = 8 * 1024;
const MAX_BODY_PREVIEW_CHARS = 300;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const UNQUOTED_SHELL_META_CHARS = new Set(["|", "&", ";", "<", ">", "`"]);

function firstLine(text: string): string {
  return text.replace(/\r\n/g, "\n").split("\n")[0]?.trim() ?? "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactPreview(
  text: string,
  knownSecrets: readonly (RedactedSecret | string)[],
  maxChars = MAX_BODY_PREVIEW_CHARS
): string {
  const redacted = redactSecretsFromText(text, knownSecrets);
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}...` : redacted;
}

function boundTimeoutMs(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_MCP_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.floor(raw), 500), MAX_MCP_TIMEOUT_MS);
}

/**
 * Quote-aware command-line tokenizer supporting Windows executable and script paths with
 * spaces and backslashes (e.g. `"C:\Program Files\Python\python.exe" "D:\My Tools\bridge.py"`).
 * Follows Windows CommandLineToArgvW backslash rules inside double quotes, supports single-quoted
 * literal segments outside double quotes, rejects unclosed quotes and unquoted shell metacharacters,
 * and is always executed via `spawn(..., { shell: false })`.
 */
export function parseBridgeCommandLine(commandLine: string): ParsedBridgeCommand {
  if (CONTROL_CHAR_PATTERN.test(commandLine)) {
    return {
      ok: false,
      errorCode: "DOC_MCP_STDIO_COMMAND_INVALID",
      reason: "Antigravity stdio bridge command contains forbidden control characters or newlines."
    };
  }

  const trimmed = commandLine.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      errorCode: "DOC_MCP_STDIO_COMMAND_EMPTY",
      reason: "Antigravity stdio MCP bridge command is empty."
    };
  }

  const tokens: string[] = [];
  let current = "";
  let tokenStarted = false;
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;

    if (inSingleQuote) {
      if (ch === "'") {
        inSingleQuote = false;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (ch === "\\") {
      // Count consecutive backslashes; per Windows CommandLineToArgvW rules, backslashes
      // are literal UNLESS immediately preceding a double quote (").
      let slashCount = 0;
      while (i < trimmed.length && trimmed[i] === "\\") {
        slashCount += 1;
        i += 1;
      }
      if (i < trimmed.length && trimmed[i] === '"') {
        tokenStarted = true;
        current += "\\".repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 1) {
          current += '"';
        } else {
          inDoubleQuote = !inDoubleQuote;
        }
        i += 1;
      } else {
        tokenStarted = true;
        current += "\\".repeat(slashCount);
      }
      continue;
    }

    if (ch === '"') {
      tokenStarted = true;
      inDoubleQuote = !inDoubleQuote;
      i += 1;
      continue;
    }

    if (!inDoubleQuote && ch === "'") {
      tokenStarted = true;
      inSingleQuote = true;
      i += 1;
      continue;
    }

    if (!inDoubleQuote && (ch === " " || ch === "\t")) {
      if (tokenStarted) {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
      i += 1;
      continue;
    }

    if (!inDoubleQuote && UNQUOTED_SHELL_META_CHARS.has(ch)) {
      return {
        ok: false,
        errorCode: "DOC_MCP_STDIO_COMMAND_UNSAFE",
        reason: `Unquoted shell metacharacter "${ch}" is forbidden in Antigravity stdio bridge command; provide a direct executable and arguments without shell chaining.`
      };
    }

    tokenStarted = true;
    current += ch;
    i += 1;
  }

  if (inDoubleQuote || inSingleQuote) {
    return {
      ok: false,
      errorCode: "DOC_MCP_STDIO_COMMAND_MALFORMED",
      reason: "Unterminated quote in Antigravity stdio bridge command."
    };
  }

  if (tokenStarted) {
    tokens.push(current);
  }

  const executable = tokens[0];
  if (executable === undefined || executable.trim().length === 0) {
    return {
      ok: false,
      errorCode: "DOC_MCP_STDIO_COMMAND_EMPTY",
      reason: "Antigravity stdio bridge command did not specify a non-empty executable."
    };
  }

  return {
    ok: true,
    executable,
    args: tokens.slice(1)
  };
}

function validateStructuredStdioCommand(cmd: StructuredStdioCommand): ParsedBridgeCommand {
  if (CONTROL_CHAR_PATTERN.test(cmd.executable) || cmd.executable.trim().length === 0) {
    return {
      ok: false,
      errorCode: "DOC_MCP_STDIO_COMMAND_INVALID",
      reason: "Structured Antigravity stdio executable must be a non-empty string without control characters."
    };
  }
  const args = cmd.args ?? [];
  for (const arg of args) {
    if (CONTROL_CHAR_PATTERN.test(arg)) {
      return {
        ok: false,
        errorCode: "DOC_MCP_STDIO_COMMAND_INVALID",
        reason: "Structured Antigravity stdio argument contains forbidden control characters."
      };
    }
  }
  return {
    ok: true,
    executable: cmd.executable,
    args: [...args]
  };
}

interface ValidatedInitializeResult {
  readonly protocolVersion: string;
  readonly serverInfo: Readonly<Record<string, unknown>> | null;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

interface ValidatedToolsListResult {
  readonly toolCount: number;
  readonly toolNamesSample: readonly string[];
}

function isJsonRpcNotification(obj: Record<string, unknown>): boolean {
  return obj["jsonrpc"] === "2.0" && typeof obj["method"] === "string" && obj["id"] === undefined;
}

function formatJsonRpcErrorObject(
  errorObj: unknown,
  knownSecrets: readonly (RedactedSecret | string)[]
): string {
  if (!isPlainObject(errorObj)) {
    return "malformed JSON-RPC error payload";
  }
  const code = errorObj["code"];
  const message =
    typeof errorObj["message"] === "string" ? errorObj["message"] : "unknown JSON-RPC error";
  return redactSecretsFromText(
    `${code !== undefined ? `code=${String(code)} ` : ""}${message}`,
    knownSecrets
  );
}

function validateInitializeEnvelope(
  raw: unknown,
  expectedId: number,
  knownSecrets: readonly (RedactedSecret | string)[]
):
  | { readonly ok: true; readonly value: ValidatedInitializeResult }
  | { readonly ok: false; readonly errorCode: string; readonly reason: string } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_JSONRPC",
      reason: "MCP initialize response is not a JSON object."
    };
  }
  if (raw["jsonrpc"] !== "2.0" || raw["id"] !== expectedId) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_JSONRPC",
      reason: `MCP initialize response has invalid JSON-RPC envelope (jsonrpc=${String(raw["jsonrpc"])}, id=${String(raw["id"])}, expected id=${expectedId}).`
    };
  }
  if (raw["error"] !== undefined) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INITIALIZE_ERROR",
      reason: `MCP initialize returned JSON-RPC error: ${formatJsonRpcErrorObject(raw["error"], knownSecrets)}`
    };
  }
  const result = raw["result"];
  if (!isPlainObject(result)) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_INITIALIZE_RESULT",
      reason: "MCP initialize response is missing a valid JSON object result."
    };
  }
  const protocolVersion = result["protocolVersion"];
  if (typeof protocolVersion !== "string" || protocolVersion.trim().length === 0) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_INITIALIZE_RESULT",
      reason: "MCP initialize result is missing a non-empty string protocolVersion."
    };
  }
  const capabilities = result["capabilities"];
  if (!isPlainObject(capabilities)) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_INITIALIZE_RESULT",
      reason: "MCP initialize result is missing a valid capabilities object."
    };
  }
  const serverInfo = isPlainObject(result["serverInfo"]) ? result["serverInfo"] : null;
  return {
    ok: true,
    value: {
      protocolVersion: protocolVersion.trim(),
      serverInfo,
      capabilities
    }
  };
}

function validateToolsListEnvelope(
  raw: unknown,
  expectedId: number,
  knownSecrets: readonly (RedactedSecret | string)[]
):
  | { readonly ok: true; readonly value: ValidatedToolsListResult }
  | { readonly ok: false; readonly errorCode: string; readonly reason: string } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_JSONRPC",
      reason: "MCP tools/list response is not a JSON object."
    };
  }
  if (raw["jsonrpc"] !== "2.0" || raw["id"] !== expectedId) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_JSONRPC",
      reason: `MCP tools/list response has invalid JSON-RPC envelope (jsonrpc=${String(raw["jsonrpc"])}, id=${String(raw["id"])}, expected id=${expectedId}).`
    };
  }
  if (raw["error"] !== undefined) {
    return {
      ok: false,
      errorCode: "DOC_MCP_TOOLS_LIST_ERROR",
      reason: `MCP tools/list returned JSON-RPC error: ${formatJsonRpcErrorObject(raw["error"], knownSecrets)}`
    };
  }
  const result = raw["result"];
  if (!isPlainObject(result) || !Array.isArray(result["tools"])) {
    return {
      ok: false,
      errorCode: "DOC_MCP_INVALID_TOOLS_LIST_RESULT",
      reason: "MCP tools/list result is missing a valid tools array."
    };
  }
  const toolNames: string[] = [];
  for (let i = 0; i < result["tools"].length; i += 1) {
    const tool = result["tools"][i];
    if (!isPlainObject(tool) || typeof tool["name"] !== "string" || tool["name"].trim().length === 0) {
      return {
        ok: false,
        errorCode: "DOC_MCP_INVALID_TOOLS_LIST_RESULT",
        reason: `MCP tools/list result contains a malformed tool descriptor at index ${i} (expected object with non-empty string name).`
      };
    }
    if (toolNames.length < 10) {
      toolNames.push(tool["name"].trim());
    }
  }
  return {
    ok: true,
    value: {
      toolCount: result["tools"].length,
      toolNamesSample: toolNames
    }
  };
}

function extractMediaType(contentTypeHeader: string | null): string {
  return (contentTypeHeader ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function isJsonMediaType(mediaType: string): boolean {
  return (
    mediaType === "application/json" ||
    (mediaType.startsWith("application/") && mediaType.endsWith("+json"))
  );
}

interface SseFrame {
  readonly event: string;
  readonly data: string;
}

class IncrementalSseParser {
  #lineBuffer = "";
  #currentEvent = "message";
  #dataLines: string[] = [];

  public feed(chunk: string): SseFrame[] {
    const frames: SseFrame[] = [];
    this.#lineBuffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    let newlineIndex = this.#lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.#lineBuffer.slice(0, newlineIndex);
      this.#lineBuffer = this.#lineBuffer.slice(newlineIndex + 1);
      this.#processLine(line, frames);
      newlineIndex = this.#lineBuffer.indexOf("\n");
    }

    return frames;
  }

  public flush(): SseFrame[] {
    const frames: SseFrame[] = [];
    if (this.#lineBuffer.length > 0) {
      this.#processLine(this.#lineBuffer, frames);
      this.#lineBuffer = "";
    }
    this.#dispatch(frames);
    return frames;
  }

  #processLine(line: string, frames: SseFrame[]): void {
    if (line.length === 0) {
      this.#dispatch(frames);
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      this.#currentEvent = value.length > 0 ? value : "message";
    } else if (field === "data") {
      this.#dataLines.push(value);
    }
  }

  #dispatch(frames: SseFrame[]): void {
    if (this.#dataLines.length > 0) {
      frames.push({
        event: this.#currentEvent,
        data: this.#dataLines.join("\n")
      });
    }
    this.#currentEvent = "message";
    this.#dataLines = [];
  }
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly errorCode: string; readonly reason: string }
> {
  if (response.body === null) {
    return { ok: true, text: "" };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let text = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("response size limit exceeded").catch(() => undefined);
        return {
          ok: false,
          errorCode: "DOC_MCP_RESPONSE_TOO_LARGE",
          reason: `MCP HTTP response exceeded maximum allowed size of ${maxBytes} bytes.`
        };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

async function readJsonRpcFromHttpResponse(input: {
  readonly response: Response;
  readonly expectedId: number;
  readonly stepName: string;
  readonly maxBytes: number;
  readonly knownSecrets: readonly (RedactedSecret | string)[];
}): Promise<
  | { readonly ok: true; readonly payload: Record<string, unknown>; readonly mediaType: string }
  | { readonly ok: false; readonly errorCode: string; readonly reason: string; readonly bodyPreview?: string }
> {
  const mediaType = extractMediaType(input.response.headers.get("content-type"));

  if (isJsonMediaType(mediaType)) {
    const bodyRes = await readBoundedResponseText(input.response, input.maxBytes);
    if (!bodyRes.ok) {
      return bodyRes;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRes.text);
    } catch {
      return {
        ok: false,
        errorCode: "DOC_MCP_INVALID_JSON",
        reason: `MCP ${input.stepName} returned HTTP ${input.response.status} (${mediaType}) with malformed JSON.`,
        bodyPreview: redactPreview(bodyRes.text, input.knownSecrets)
      };
    }
    if (!isPlainObject(parsed)) {
      return {
        ok: false,
        errorCode: "DOC_MCP_INVALID_JSONRPC",
        reason: `MCP ${input.stepName} returned JSON that is not a JSON-RPC object.`,
        bodyPreview: redactPreview(bodyRes.text, input.knownSecrets)
      };
    }
    return { ok: true, payload: parsed, mediaType };
  }

  if (mediaType === "text/event-stream") {
    if (input.response.body === null) {
      return {
        ok: false,
        errorCode: "DOC_MCP_SSE_MISSING_RESPONSE",
        reason: `MCP ${input.stepName} returned empty text/event-stream response body.`
      };
    }

    const reader = input.response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = new IncrementalSseParser();
    let totalBytes = 0;

    const inspectFrames = (
      frames: readonly SseFrame[]
    ):
      | { readonly found: true; readonly payload: Record<string, unknown> }
      | { readonly found: false; readonly error?: { readonly errorCode: string; readonly reason: string; readonly bodyPreview?: string } } => {
      for (const frame of frames) {
        const trimmedData = frame.data.trim();
        if (trimmedData.length === 0) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmedData);
        } catch {
          return {
            found: false,
            error: {
              errorCode: "DOC_MCP_INVALID_SSE_JSON",
              reason: `MCP ${input.stepName} SSE event "${frame.event}" contained malformed JSON.`,
              bodyPreview: redactPreview(trimmedData, input.knownSecrets)
            }
          };
        }
        if (!isPlainObject(parsed)) {
          return {
            found: false,
            error: {
              errorCode: "DOC_MCP_INVALID_JSONRPC",
              reason: `MCP ${input.stepName} SSE event "${frame.event}" did not contain a JSON-RPC object.`
            }
          };
        }
        if (isJsonRpcNotification(parsed)) {
          continue;
        }
        if (parsed["id"] === input.expectedId) {
          return { found: true, payload: parsed };
        }
      }
      return { found: false };
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        totalBytes += value.byteLength;
        if (totalBytes > input.maxBytes) {
          await reader.cancel("SSE size limit exceeded").catch(() => undefined);
          return {
            ok: false,
            errorCode: "DOC_MCP_RESPONSE_TOO_LARGE",
            reason: `MCP ${input.stepName} SSE stream exceeded maximum allowed size of ${input.maxBytes} bytes.`
          };
        }
        const frames = parser.feed(decoder.decode(value, { stream: true }));
        const checked = inspectFrames(frames);
        if (checked.found) {
          await reader.cancel("matched JSON-RPC response").catch(() => undefined);
          return { ok: true, payload: checked.payload, mediaType };
        }
        if (checked.error !== undefined) {
          await reader.cancel("invalid SSE payload").catch(() => undefined);
          return { ok: false, ...checked.error };
        }
      }

      const trailingFrames = parser.feed(decoder.decode()).concat(parser.flush());
      const checked = inspectFrames(trailingFrames);
      if (checked.found) {
        return { ok: true, payload: checked.payload, mediaType };
      }
      if (checked.error !== undefined) {
        return { ok: false, ...checked.error };
      }

      return {
        ok: false,
        errorCode: "DOC_MCP_SSE_MISSING_RESPONSE",
        reason: `MCP ${input.stepName} text/event-stream closed without returning JSON-RPC response id=${input.expectedId}.`
      };
    } finally {
      reader.releaseLock();
    }
  }

  // Strictly reject unexpected Content-Type instead of guessing SSE from body text.
  const bodyRes = await readBoundedResponseText(input.response, Math.min(input.maxBytes, 4096)).catch(
    () => ({ ok: true as const, text: "" })
  );
  return {
    ok: false,
    errorCode: "DOC_MCP_UNEXPECTED_CONTENT_TYPE",
    reason: `MCP ${input.stepName} returned unsupported Content-Type "${mediaType || "(missing)"}" (expected application/json or text/event-stream).`,
    ...(bodyRes.ok && bodyRes.text.length > 0
      ? { bodyPreview: redactPreview(bodyRes.text, input.knownSecrets) }
      : {})
  };
}

function classifyNonOkHttpStatus(httpStatus: number): {
  readonly status: "BLOCKED" | "FAIL";
  readonly errorCode: string;
} {
  if (httpStatus === 401 || httpStatus === 403) {
    return { status: "BLOCKED", errorCode: "DOC_MCP_AUTH_REJECTED" };
  }
  if (httpStatus === 400 || httpStatus === 405 || httpStatus === 415 || httpStatus === 422) {
    return { status: "FAIL", errorCode: "DOC_MCP_HTTP_PROTOCOL_ERROR" };
  }
  return { status: "BLOCKED", errorCode: "DOC_MCP_HTTP_UNAVAILABLE" };
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errObj = error as { name?: unknown; code?: unknown };
  return (
    errObj.name === "TimeoutError" ||
    errObj.name === "AbortError" ||
    errObj.code === "ABORT_ERR"
  );
}

async function probeAntigravityMcpStreamableHttp(input: {
  readonly endpoint: string;
  readonly authSecret?: RedactedSecret;
  readonly knownSecrets: readonly (RedactedSecret | string)[];
  readonly timeoutMs: number;
}): Promise<DoctorCheckResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.endpoint);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`unsupported protocol "${parsedUrl.protocol}"`);
    }
  } catch (error) {
    const detail = redactSecretsFromText(
      error instanceof Error ? error.message : "invalid URL",
      input.knownSecrets
    );
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      errorCode: "DOC_MCP_INVALID_ENDPOINT",
      summary: `Invalid Antigravity MCP HTTP endpoint "${redactSecretsFromText(input.endpoint, input.knownSecrets)}": ${detail}`,
      remediation: "Set providers.antigravity.bridgeEndpoint to a valid http:// or https:// MCP endpoint."
    };
  }

  const sanitizedEndpoint = redactSecretsFromText(parsedUrl.toString(), input.knownSecrets);
  const deadline = Date.now() + input.timeoutMs;
  const remainingTimeout = (): number => Math.max(100, deadline - Date.now());

  const buildHeaders = (extra?: { readonly sessionId?: string; readonly protocolVersion?: string }): Record<string, string> => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    };
    if (input.authSecret !== undefined) {
      headers["authorization"] = `Bearer ${input.authSecret.expose()}`;
    }
    if (extra?.sessionId !== undefined) {
      headers["mcp-session-id"] = extra.sessionId;
    }
    if (extra?.protocolVersion !== undefined) {
      headers["mcp-protocol-version"] = extra.protocolVersion;
    }
    return headers;
  };

  const makeTransportError = (step: string, error: unknown): DoctorCheckResult => {
    const isTimeout = isTimeoutOrAbortError(error);
    const detail = redactSecretsFromText(
      error instanceof Error ? error.message : "connection failed",
      input.knownSecrets
    );
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: true,
      exitCode: null,
      errorCode: isTimeout ? "DOC_MCP_HANDSHAKE_TIMEOUT" : "DOC_MCP_CONNECTION_UNAVAILABLE",
      summary: isTimeout
        ? `Timed out after ${input.timeoutMs}ms during MCP HTTP ${step} against "${sanitizedEndpoint}".`
        : `Failed to connect to Antigravity MCP HTTP bridge at "${sanitizedEndpoint}" during ${step}: ${detail}`,
      evidence: { transport: "http", endpoint: sanitizedEndpoint, step },
      remediation:
        "Ensure the Antigravity MCP HTTP bridge is running and reachable at providers.antigravity.bridgeEndpoint."
    };
  };

  // Step 1: POST initialize (id = 1)
  let initResponse: Response;
  try {
    initResponse = await fetch(parsedUrl, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_SUPPORTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: MCP_CLIENT_INFO
        }
      }),
      signal: AbortSignal.timeout(remainingTimeout())
    });
  } catch (error) {
    return makeTransportError("initialize", error);
  }

  if (!initResponse.ok) {
    const bodyRes = await readBoundedResponseText(initResponse, 4096).catch(() => ({
      ok: true as const,
      text: ""
    }));
    const classified = classifyNonOkHttpStatus(initResponse.status);
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: classified.status,
      executed: true,
      exitCode: initResponse.status,
      errorCode: classified.errorCode,
      summary: `MCP HTTP endpoint returned HTTP ${initResponse.status} during initialize handshake.`,
      evidence: {
        transport: "http",
        endpoint: sanitizedEndpoint,
        httpStatus: initResponse.status,
        contentType: extractMediaType(initResponse.headers.get("content-type")) || null,
        bodyPreview: bodyRes.ok ? redactPreview(bodyRes.text, input.knownSecrets) : null
      },
      remediation:
        classified.errorCode === "DOC_MCP_AUTH_REJECTED"
          ? "Verify providers.antigravity.authTokenSecretRef resolves to a valid MCP bridge token."
          : "Verify the Antigravity MCP Streamable HTTP server is running and supports JSON-RPC initialize."
    };
  }

  const sessionId = initResponse.headers.get("mcp-session-id")?.trim() || undefined;

  let initRead;
  try {
    initRead = await readJsonRpcFromHttpResponse({
      response: initResponse,
      expectedId: 1,
      stepName: "initialize",
      maxBytes: MAX_MCP_HTTP_BODY_BYTES,
      knownSecrets: input.knownSecrets
    });
  } catch (error) {
    return makeTransportError("initialize response read", error);
  }

  if (!initRead.ok) {
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "FAIL",
      executed: true,
      exitCode: 1,
      errorCode: initRead.errorCode,
      summary: initRead.reason,
      evidence: {
        transport: "http",
        endpoint: sanitizedEndpoint,
        ...(initRead.bodyPreview !== undefined ? { bodyPreview: initRead.bodyPreview } : {})
      },
      remediation: "Verify the endpoint serves valid MCP JSON-RPC 2.0 responses with application/json or text/event-stream."
    };
  }

  const initValid = validateInitializeEnvelope(initRead.payload, 1, input.knownSecrets);
  if (!initValid.ok) {
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "FAIL",
      executed: true,
      exitCode: 1,
      errorCode: initValid.errorCode,
      summary: initValid.reason,
      evidence: { transport: "http", endpoint: sanitizedEndpoint },
      remediation: "Verify MCP server protocol version and initialize response structure."
    };
  }

  const sessionHeaders = buildHeaders({
    ...(sessionId !== undefined ? { sessionId } : {}),
    protocolVersion: initValid.value.protocolVersion
  });

  // Step 2: POST notifications/initialized (propagating Mcp-Session-Id when present)
  let notifResponse: Response;
  try {
    notifResponse = await fetch(parsedUrl, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized"
      }),
      signal: AbortSignal.timeout(remainingTimeout())
    });
  } catch (error) {
    return makeTransportError("notifications/initialized", error);
  }

  if (!notifResponse.ok) {
    const bodyRes = await readBoundedResponseText(notifResponse, 4096).catch(() => ({
      ok: true as const,
      text: ""
    }));
    const classified = classifyNonOkHttpStatus(notifResponse.status);
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: classified.status === "BLOCKED" && classified.errorCode === "DOC_MCP_AUTH_REJECTED" ? "BLOCKED" : "FAIL",
      executed: true,
      exitCode: notifResponse.status,
      errorCode:
        classified.errorCode === "DOC_MCP_AUTH_REJECTED"
          ? "DOC_MCP_AUTH_REJECTED"
          : "DOC_MCP_INITIALIZED_NOTIFICATION_FAILED",
      summary: `MCP HTTP notifications/initialized failed with HTTP ${notifResponse.status} after initialize.`,
      evidence: {
        transport: "http",
        endpoint: sanitizedEndpoint,
        httpStatus: notifResponse.status,
        hasSessionId: sessionId !== undefined,
        bodyPreview: bodyRes.ok ? redactPreview(bodyRes.text, input.knownSecrets) : null
      },
      remediation: "Verify the MCP bridge accepts notifications/initialized and Mcp-Session-Id headers."
    };
  }
  await notifResponse.body?.cancel().catch(() => undefined);

  // Step 3: POST tools/list (id = 2)
  let toolsResponse: Response;
  try {
    toolsResponse = await fetch(parsedUrl, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {}
      }),
      signal: AbortSignal.timeout(remainingTimeout())
    });
  } catch (error) {
    return makeTransportError("tools/list", error);
  }

  if (!toolsResponse.ok) {
    const bodyRes = await readBoundedResponseText(toolsResponse, 4096).catch(() => ({
      ok: true as const,
      text: ""
    }));
    const classified = classifyNonOkHttpStatus(toolsResponse.status);
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: classified.errorCode === "DOC_MCP_AUTH_REJECTED" ? "BLOCKED" : "FAIL",
      executed: true,
      exitCode: toolsResponse.status,
      errorCode:
        classified.errorCode === "DOC_MCP_AUTH_REJECTED"
          ? "DOC_MCP_AUTH_REJECTED"
          : "DOC_MCP_TOOLS_LIST_HTTP_ERROR",
      summary: `MCP initialize succeeded, but tools/list returned HTTP ${toolsResponse.status}.`,
      evidence: {
        transport: "http",
        endpoint: sanitizedEndpoint,
        httpStatus: toolsResponse.status,
        hasSessionId: sessionId !== undefined,
        bodyPreview: bodyRes.ok ? redactPreview(bodyRes.text, input.knownSecrets) : null
      },
      remediation: "Verify the MCP bridge implements tools/list and honors Mcp-Session-Id."
    };
  }

  let toolsRead;
  try {
    toolsRead = await readJsonRpcFromHttpResponse({
      response: toolsResponse,
      expectedId: 2,
      stepName: "tools/list",
      maxBytes: MAX_MCP_HTTP_BODY_BYTES,
      knownSecrets: input.knownSecrets
    });
  } catch (error) {
    return makeTransportError("tools/list response read", error);
  }

  if (!toolsRead.ok) {
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "FAIL",
      executed: true,
      exitCode: 1,
      errorCode: toolsRead.errorCode,
      summary: toolsRead.reason,
      evidence: {
        transport: "http",
        endpoint: sanitizedEndpoint,
        ...(toolsRead.bodyPreview !== undefined ? { bodyPreview: toolsRead.bodyPreview } : {})
      },
      remediation: "Verify tools/list returns valid JSON-RPC 2.0 with application/json or text/event-stream."
    };
  }

  const toolsValid = validateToolsListEnvelope(toolsRead.payload, 2, input.knownSecrets);
  if (!toolsValid.ok) {
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "FAIL",
      executed: true,
      exitCode: 1,
      errorCode: toolsValid.errorCode,
      summary: toolsValid.reason,
      evidence: { transport: "http", endpoint: sanitizedEndpoint },
      remediation: "Verify MCP server tools/list returns a well-formed result.tools array."
    };
  }

  return {
    id: "antigravity_mcp",
    name: "Antigravity MCP Bridge Handshake",
    required: true,
    status: "PASS",
    executed: true,
    exitCode: 0,
    summary: `MCP HTTP handshake succeeded (protocol=${initValid.value.protocolVersion}, tools=${toolsValid.value.toolCount}).`,
    evidence: {
      transport: "http",
      endpoint: sanitizedEndpoint,
      responseMediaType: initRead.mediaType,
      protocolVersion: initValid.value.protocolVersion,
      serverInfo: initValid.value.serverInfo,
      hasSessionId: sessionId !== undefined,
      capabilities: initValid.value.capabilities,
      discoveredToolCount: toolsValid.value.toolCount,
      toolNamesSample: toolsValid.value.toolNamesSample
    }
  };
}

/**
 * Legacy MCP HTTP+SSE transport probe (MCP 2024-11-05):
 * 1. GET <bridgeEndpoint> expecting Content-Type: text/event-stream and `event: endpoint`.
 * 2. POST initialize (id=1) to the advertised same-origin message endpoint; match response id=1 on SSE stream.
 * 3. POST notifications/initialized.
 * 4. POST tools/list (id=2); match and validate response id=2 on SSE stream.
 */
async function probeAntigravityMcpLegacySse(input: {
  readonly endpoint: string;
  readonly authSecret?: RedactedSecret;
  readonly knownSecrets: readonly (RedactedSecret | string)[];
  readonly timeoutMs: number;
}): Promise<DoctorCheckResult> {
  let bridgeUrl: URL;
  try {
    bridgeUrl = new URL(input.endpoint);
    if (bridgeUrl.protocol !== "http:" && bridgeUrl.protocol !== "https:") {
      throw new Error(`unsupported protocol "${bridgeUrl.protocol}"`);
    }
  } catch (error) {
    const detail = redactSecretsFromText(
      error instanceof Error ? error.message : "invalid URL",
      input.knownSecrets
    );
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      errorCode: "DOC_MCP_INVALID_ENDPOINT",
      summary: `Invalid Antigravity MCP SSE endpoint "${redactSecretsFromText(input.endpoint, input.knownSecrets)}": ${detail}`,
      remediation: "Set providers.antigravity.bridgeEndpoint to a valid http:// or https:// SSE endpoint."
    };
  }

  const sanitizedEndpoint = redactSecretsFromText(bridgeUrl.toString(), input.knownSecrets);
  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${input.timeoutMs}ms waiting for MCP SSE handshake.`));
  }, input.timeoutMs);
  timeoutTimer.unref?.();

  const authHeaders = (): Record<string, string> =>
    input.authSecret !== undefined
      ? { authorization: `Bearer ${input.authSecret.expose()}` }
      : {};

  let cancelActiveStream: (() => Promise<void>) | undefined;

  try {
    let sseResponse: Response;
    try {
      sseResponse = await fetch(bridgeUrl, {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          ...authHeaders()
        },
        signal: controller.signal
      });
    } catch (error) {
      const isTimeout = isTimeoutOrAbortError(error) || controller.signal.aborted;
      const detail = redactSecretsFromText(
        error instanceof Error ? error.message : "connection failed",
        input.knownSecrets
      );
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: true,
        exitCode: null,
        errorCode: isTimeout ? "DOC_MCP_HANDSHAKE_TIMEOUT" : "DOC_MCP_CONNECTION_UNAVAILABLE",
        summary: isTimeout
          ? `Timed out after ${input.timeoutMs}ms opening MCP SSE stream at "${sanitizedEndpoint}".`
          : `Failed to open Antigravity MCP SSE stream at "${sanitizedEndpoint}": ${detail}`,
        evidence: { transport: "sse", endpoint: sanitizedEndpoint },
        remediation: "Ensure the Antigravity MCP SSE bridge is running and reachable at bridgeEndpoint."
      };
    }

    if (!sseResponse.ok) {
      const bodyRes = await readBoundedResponseText(sseResponse, 4096).catch(() => ({
        ok: true as const,
        text: ""
      }));
      if (sseResponse.status === 405) {
        return {
          id: "antigravity_mcp",
          name: "Antigravity MCP Bridge Handshake",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: 405,
          errorCode: "DOC_MCP_SSE_METHOD_NOT_ALLOWED",
          summary:
            'MCP SSE GET probe received HTTP 405 Method Not Allowed; endpoint may be Streamable HTTP rather than legacy SSE.',
          evidence: {
            transport: "sse",
            endpoint: sanitizedEndpoint,
            httpStatus: 405,
            bodyPreview: bodyRes.ok ? redactPreview(bodyRes.text, input.knownSecrets) : null
          },
          remediation:
            'If your server implements MCP Streamable HTTP (POST), set providers.antigravity.bridgeTransport="http".'
        };
      }
      const classified = classifyNonOkHttpStatus(sseResponse.status);
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: classified.status,
        executed: true,
        exitCode: sseResponse.status,
        errorCode: classified.errorCode,
        summary: `MCP SSE GET endpoint returned HTTP ${sseResponse.status}.`,
        evidence: {
          transport: "sse",
          endpoint: sanitizedEndpoint,
          httpStatus: sseResponse.status,
          bodyPreview: bodyRes.ok ? redactPreview(bodyRes.text, input.knownSecrets) : null
        },
        remediation:
          classified.errorCode === "DOC_MCP_AUTH_REJECTED"
            ? "Verify providers.antigravity.authTokenSecretRef resolves to a valid MCP bridge token."
            : "Verify the Antigravity MCP SSE bridge is healthy."
      };
    }

    const mediaType = extractMediaType(sseResponse.headers.get("content-type"));
    if (mediaType !== "text/event-stream" || sseResponse.body === null) {
      await sseResponse.body?.cancel().catch(() => undefined);
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "FAIL",
        executed: true,
        exitCode: 1,
        errorCode: "DOC_MCP_UNEXPECTED_CONTENT_TYPE",
        summary: `MCP SSE GET endpoint returned Content-Type "${mediaType || "(missing)"}" instead of text/event-stream.`,
        evidence: { transport: "sse", endpoint: sanitizedEndpoint, contentType: mediaType || null },
        remediation:
          'Verify bridgeEndpoint serves an MCP SSE stream (text/event-stream) or switch bridgeTransport to "http".'
      };
    }

    // Background bounded SSE reader dispatching `endpoint` and JSON-RPC responses by ID.
    let streamError: { readonly status: "FAIL" | "BLOCKED"; readonly errorCode: string; readonly reason: string } | null = null;
    let streamClosed = false;
    let messageEndpointUrl: URL | null = null;
    const receivedById = new Map<number, Record<string, unknown>>();
    const waiters: Array<() => void> = [];
    const notifyWaiters = (): void => {
      while (waiters.length > 0) {
        const fn = waiters.shift();
        fn?.();
      }
    };

    const failStream = (status: "FAIL" | "BLOCKED", errorCode: string, reason: string): void => {
      if (streamError === null) {
        streamError = { status, errorCode, reason };
      }
      notifyWaiters();
    };

    const reader = sseResponse.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = new IncrementalSseParser();
    cancelActiveStream = async () => {
      await reader.cancel("handshake completed or aborted").catch(() => undefined);
    };

    const handleFrame = (frame: SseFrame): void => {
      const data = frame.data.trim();
      if (data.length === 0) {
        return;
      }
      if (frame.event === "endpoint") {
        if (messageEndpointUrl !== null) {
          return;
        }
        try {
          const resolved = new URL(data, bridgeUrl);
          if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
            failStream("FAIL", "DOC_MCP_SSE_INVALID_ENDPOINT", `SSE endpoint event advertised unsupported URL protocol "${resolved.protocol}".`);
            return;
          }
          if (input.authSecret !== undefined && resolved.origin !== bridgeUrl.origin) {
            failStream(
              "FAIL",
              "DOC_MCP_SSE_CROSS_ORIGIN_ENDPOINT",
              "Refusing SSE message endpoint on a different origin while authentication credentials are configured."
            );
            return;
          }
          messageEndpointUrl = resolved;
          notifyWaiters();
        } catch {
          failStream("FAIL", "DOC_MCP_SSE_INVALID_ENDPOINT", "SSE endpoint event contained an invalid URL.");
        }
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        failStream(
          "FAIL",
          "DOC_MCP_INVALID_SSE_JSON",
          `MCP SSE event "${frame.event}" contained malformed JSON.`
        );
        return;
      }
      if (!isPlainObject(parsed)) {
        failStream(
          "FAIL",
          "DOC_MCP_INVALID_JSONRPC",
          `MCP SSE event "${frame.event}" did not contain a JSON-RPC object.`
        );
        return;
      }
      if (isJsonRpcNotification(parsed)) {
        return;
      }
      if (typeof parsed["id"] === "number") {
        receivedById.set(parsed["id"], parsed);
        notifyWaiters();
      }
    };

    const pumpPromise = (async () => {
      let totalBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          totalBytes += value.byteLength;
          if (totalBytes > MAX_MCP_HTTP_BODY_BYTES) {
            failStream(
              "FAIL",
              "DOC_MCP_RESPONSE_TOO_LARGE",
              `MCP SSE stream exceeded maximum allowed size of ${MAX_MCP_HTTP_BODY_BYTES} bytes.`
            );
            await reader.cancel("SSE stream size exceeded").catch(() => undefined);
            return;
          }
          for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
            handleFrame(frame);
            if (streamError !== null) {
              await reader.cancel("SSE protocol error").catch(() => undefined);
              return;
            }
          }
        }
        for (const frame of parser.feed(decoder.decode()).concat(parser.flush())) {
          handleFrame(frame);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          failStream(
            "BLOCKED",
            "DOC_MCP_CONNECTION_UNAVAILABLE",
            `MCP SSE stream read failed: ${redactSecretsFromText(error instanceof Error ? error.message : "stream error", input.knownSecrets)}`
          );
        }
      } finally {
        streamClosed = true;
        reader.releaseLock();
        notifyWaiters();
      }
    })();

    const waitForCondition = async <T>(
      check: () => T | undefined,
      missingError: { readonly status: "FAIL" | "BLOCKED"; readonly errorCode: string; readonly reason: string }
    ): Promise<
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly status: "FAIL" | "BLOCKED"; readonly errorCode: string; readonly reason: string }
    > => {
      for (;;) {
        const ready = check();
        if (ready !== undefined) {
          return { ok: true, value: ready };
        }
        if (streamError !== null) {
          return { ok: false, ...streamError };
        }
        if (controller.signal.aborted) {
          return {
            ok: false,
            status: "BLOCKED",
            errorCode: "DOC_MCP_HANDSHAKE_TIMEOUT",
            reason: `Timed out after ${input.timeoutMs}ms waiting for MCP SSE handshake response.`
          };
        }
        if (streamClosed) {
          return { ok: false, ...missingError };
        }
        await new Promise<void>((res) => {
          const onAbort = (): void => res();
          controller.signal.addEventListener("abort", onAbort, { once: true });
          waiters.push(() => {
            controller.signal.removeEventListener("abort", onAbort);
            res();
          });
        });
      }
    };

    // Wait for `event: endpoint`
    const endpointRes = await waitForCondition(
      () => messageEndpointUrl ?? undefined,
      {
        status: "FAIL",
        errorCode: "DOC_MCP_SSE_MISSING_ENDPOINT",
        reason: "MCP SSE stream closed without advertising a message endpoint event."
      }
    );
    if (!endpointRes.ok) {
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: endpointRes.status,
        executed: true,
        exitCode: endpointRes.status === "FAIL" ? 1 : null,
        errorCode: endpointRes.errorCode,
        summary: endpointRes.reason,
        evidence: { transport: "sse", endpoint: sanitizedEndpoint },
        remediation: "Verify the legacy SSE MCP server emits an initial `event: endpoint` frame."
      };
    }

    const postUrl = endpointRes.value;
    const sanitizedPostUrl = redactSecretsFromText(postUrl.toString(), input.knownSecrets);

    const postSseRequest = async (
      stepName: string,
      body: Record<string, unknown>,
      expectedId?: number
    ): Promise<
      | { readonly ok: true; readonly responsePayload?: Record<string, unknown> }
      | { readonly ok: false; readonly result: DoctorCheckResult }
    > => {
      let resp: Response;
      try {
        resp = await fetch(postUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...authHeaders()
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } catch (error) {
        const isTimeout = isTimeoutOrAbortError(error) || controller.signal.aborted;
        const detail = redactSecretsFromText(
          error instanceof Error ? error.message : "connection failed",
          input.knownSecrets
        );
        return {
          ok: false,
          result: {
            id: "antigravity_mcp",
            name: "Antigravity MCP Bridge Handshake",
            required: true,
            status: "BLOCKED",
            executed: true,
            exitCode: null,
            errorCode: isTimeout ? "DOC_MCP_HANDSHAKE_TIMEOUT" : "DOC_MCP_CONNECTION_UNAVAILABLE",
            summary: `MCP SSE POST ${stepName} to "${sanitizedPostUrl}" failed: ${detail}`,
            evidence: { transport: "sse", endpoint: sanitizedEndpoint, messageEndpoint: sanitizedPostUrl },
            remediation: "Ensure the MCP SSE message endpoint is reachable and healthy."
          }
        };
      }

      if (!resp.ok) {
        const bodyRes = await readBoundedResponseText(resp, 4096).catch(() => ({
          ok: true as const,
          text: ""
        }));
        const classified = classifyNonOkHttpStatus(resp.status);
        return {
          ok: false,
          result: {
            id: "antigravity_mcp",
            name: "Antigravity MCP Bridge Handshake",
            required: true,
            status: classified.errorCode === "DOC_MCP_AUTH_REJECTED" ? "BLOCKED" : "FAIL",
            executed: true,
            exitCode: resp.status,
            errorCode: classified.errorCode,
            summary: `MCP SSE POST ${stepName} returned HTTP ${resp.status}.`,
            evidence: {
              transport: "sse",
              endpoint: sanitizedEndpoint,
              messageEndpoint: sanitizedPostUrl,
              httpStatus: resp.status,
              bodyPreview: bodyRes.ok ? redactPreview(bodyRes.text, input.knownSecrets) : null
            },
            remediation: "Verify the MCP SSE message endpoint accepts JSON-RPC 2.0 POST requests."
          }
        };
      }

      if (expectedId === undefined) {
        await resp.body?.cancel().catch(() => undefined);
        return { ok: true };
      }

      const respMediaType = extractMediaType(resp.headers.get("content-type"));
      if (resp.status === 202 || resp.status === 204 || respMediaType.length === 0) {
        await resp.body?.cancel().catch(() => undefined);
        const waited = await waitForCondition(
          () => receivedById.get(expectedId),
          {
            status: "FAIL",
            errorCode: "DOC_MCP_SSE_MISSING_RESPONSE",
            reason: `MCP SSE stream closed without delivering JSON-RPC response id=${expectedId} for ${stepName}.`
          }
        );
        if (!waited.ok) {
          return {
            ok: false,
            result: {
              id: "antigravity_mcp",
              name: "Antigravity MCP Bridge Handshake",
              required: true,
              status: waited.status,
              executed: true,
              exitCode: waited.status === "FAIL" ? 1 : null,
              errorCode: waited.errorCode,
              summary: waited.reason,
              evidence: { transport: "sse", endpoint: sanitizedEndpoint, messageEndpoint: sanitizedPostUrl },
              remediation: "Verify the MCP SSE server emits JSON-RPC responses matching request IDs on the SSE stream."
            }
          };
        }
        return { ok: true, responsePayload: waited.value };
      }

      if (isJsonMediaType(respMediaType)) {
        const directRead = await readJsonRpcFromHttpResponse({
          response: resp,
          expectedId,
          stepName,
          maxBytes: MAX_MCP_HTTP_BODY_BYTES,
          knownSecrets: input.knownSecrets
        });
        if (!directRead.ok) {
          return {
            ok: false,
            result: {
              id: "antigravity_mcp",
              name: "Antigravity MCP Bridge Handshake",
              required: true,
              status: "FAIL",
              executed: true,
              exitCode: 1,
              errorCode: directRead.errorCode,
              summary: directRead.reason,
              evidence: {
                transport: "sse",
                endpoint: sanitizedEndpoint,
                messageEndpoint: sanitizedPostUrl,
                ...(directRead.bodyPreview !== undefined ? { bodyPreview: directRead.bodyPreview } : {})
              }
            }
          };
        }
        return { ok: true, responsePayload: directRead.payload };
      }

      await resp.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        result: {
          id: "antigravity_mcp",
          name: "Antigravity MCP Bridge Handshake",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_MCP_UNEXPECTED_CONTENT_TYPE",
          summary: `MCP SSE POST ${stepName} returned unexpected Content-Type "${respMediaType}".`,
          evidence: { transport: "sse", endpoint: sanitizedEndpoint, messageEndpoint: sanitizedPostUrl }
        }
      };
    };

    // Step 1: initialize (id=1)
    const initPost = await postSseRequest(
      "initialize",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_SUPPORTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: MCP_CLIENT_INFO
        }
      },
      1
    );
    if (!initPost.ok) {
      return initPost.result;
    }

    const initValid = validateInitializeEnvelope(initPost.responsePayload, 1, input.knownSecrets);
    if (!initValid.ok) {
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "FAIL",
        executed: true,
        exitCode: 1,
        errorCode: initValid.errorCode,
        summary: initValid.reason,
        evidence: { transport: "sse", endpoint: sanitizedEndpoint }
      };
    }

    // Step 2: notifications/initialized
    const notifPost = await postSseRequest("notifications/initialized", {
      jsonrpc: "2.0",
      method: "notifications/initialized"
    });
    if (!notifPost.ok) {
      return notifPost.result;
    }

    // Step 3: tools/list (id=2)
    const toolsPost = await postSseRequest(
      "tools/list",
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {}
      },
      2
    );
    if (!toolsPost.ok) {
      return toolsPost.result;
    }

    const toolsValid = validateToolsListEnvelope(toolsPost.responsePayload, 2, input.knownSecrets);
    if (!toolsValid.ok) {
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "FAIL",
        executed: true,
        exitCode: 1,
        errorCode: toolsValid.errorCode,
        summary: toolsValid.reason,
        evidence: { transport: "sse", endpoint: sanitizedEndpoint }
      };
    }

    controller.abort();
    await pumpPromise.catch(() => undefined);

    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "PASS",
      executed: true,
      exitCode: 0,
      summary: `MCP SSE handshake succeeded (protocol=${initValid.value.protocolVersion}, tools=${toolsValid.value.toolCount}).`,
      evidence: {
        transport: "sse",
        endpoint: sanitizedEndpoint,
        messageEndpoint: sanitizedPostUrl,
        protocolVersion: initValid.value.protocolVersion,
        serverInfo: initValid.value.serverInfo,
        capabilities: initValid.value.capabilities,
        discoveredToolCount: toolsValid.value.toolCount,
        toolNamesSample: toolsValid.value.toolNamesSample
      }
    };
  } finally {
    clearTimeout(timeoutTimer);
    if (!controller.signal.aborted) {
      controller.abort();
    }
    if (cancelActiveStream !== undefined) {
      await cancelActiveStream();
    }
  }
}

function terminateChildProcessSafely(child: ReturnType<typeof spawn>): void {
  try {
    child.stdin?.end();
  } catch {
    // Ignore stream close errors.
  }
  try {
    child.stdout?.destroy();
  } catch {
    // Ignore stream close errors.
  }
  try {
    child.stderr?.destroy();
  } catch {
    // Ignore stream close errors.
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill();
  } catch {
    // Ignore kill errors.
  }
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killerEnv = buildSanitizedSubprocessEnv({
        profile: "static_check",
        parentEnv: process.env,
        platform: process.platform
      });
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        env: killerEnv,
        stdio: "ignore"
      });
      killer.on("error", () => undefined);
      killer.unref();
    } catch {
      // Ignore best-effort tree cleanup errors.
    }
  }
}

async function probeAntigravityMcpStdio(input: {
  readonly parsedCommand: ParsedBridgeCommand;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly knownSecrets: readonly (RedactedSecret | string)[];
  readonly timeoutMs: number;
}): Promise<DoctorCheckResult> {
  if (!input.parsedCommand.ok) {
    const isEmpty = input.parsedCommand.errorCode === "DOC_MCP_STDIO_COMMAND_EMPTY";
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: isEmpty ? "BLOCKED" : "FAIL",
      executed: false,
      exitCode: null,
      errorCode: input.parsedCommand.errorCode,
      summary: redactSecretsFromText(input.parsedCommand.reason, input.knownSecrets),
      remediation:
        'Configure a valid quoted executable + arguments in --antigravity-cmd / FACTORY_ANTIGRAVITY_BRIDGE_CMD (e.g. `"C:\\Program Files\\Python\\python.exe" "D:\\Tools\\bridge.py"`).'
    };
  }

  const { executable, args } = input.parsedCommand;

  return new Promise<DoctorCheckResult>((resolvePromise) => {
    let settled = false;
    let phase: "initialize" | "tools_list" = "initialize";
    let initInfo: ValidatedInitializeResult | null = null;
    let stdoutBuffer = "";
    let stdoutBytes = 0;
    let stderrText = "";
    let stderrBytes = 0;
    let stderrTruncated = false;
    let stdinErrorDetail: string | null = null;

    const mcpBridgeAdditionalEnv: Record<string, string> = {
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8"
    };
    for (const allowedBridgeKey of [
      "AGY_BRIDGE_ROOT",
      "AGY_BINARY",
      "AGY_MODEL_PRIORITY",
      "AGY_MODEL_COOLDOWN_SECONDS",
      "AGY_MODEL_MAX_RETRIES",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR"
    ]) {
      const v = input.env[allowedBridgeKey];
      if (typeof v === "string" && v.trim().length > 0) {
        mcpBridgeAdditionalEnv[allowedBridgeKey] = v;
      }
    }
    const sanitizedMcpEnv = buildSanitizedSubprocessEnv({
      profile: "static_check",
      parentEnv: input.env,
      additionalEnv: mcpBridgeAdditionalEnv,
      platform: process.platform
    });

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [...args], {
        shell: false,
        windowsHide: true,
        env: sanitizedMcpEnv,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (error) {
      const detail = redactSecretsFromText(
        error instanceof Error ? error.message : "spawn failed",
        input.knownSecrets
      );
      resolvePromise({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_MCP_SPAWN_FAILED",
        summary: `Failed to spawn Antigravity stdio MCP bridge "${executable}": ${detail}`,
        evidence: { transport: "stdio", command: executable },
        remediation: "Verify the configured MCP bridge executable path and permissions."
      });
      return;
    }

    const buildStderrEvidence = (): Readonly<Record<string, unknown>> => ({
      transport: "stdio",
      command: executable,
      argCount: args.length,
      phase,
      ...(stdinErrorDetail !== null ? { stdinError: stdinErrorDetail } : {}),
      ...(stderrText.length > 0
        ? {
            stderrPreview: redactPreview(stderrText, input.knownSecrets, MAX_MCP_STDERR_BYTES),
            stderrTruncated
          }
        : {})
    });

    const finish = (result: DoctorCheckResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      terminateChildProcessSafely(child);
      resolvePromise(result);
    };

    const safeWriteStdin = (message: Record<string, unknown>, stepLabel: string): boolean => {
      if (settled) {
        return false;
      }
      const stdin = child.stdin;
      if (stdin === null || stdin.destroyed || !stdin.writable) {
        stdinErrorDetail = `stdin unavailable while sending ${stepLabel}`;
        return false;
      }
      const serialized = `${JSON.stringify(message)}\n`;
      try {
        stdin.write(serialized, "utf8", (err) => {
          if (err !== null && err !== undefined) {
            stdinErrorDetail = redactSecretsFromText(
              `${stepLabel} stdin write failed: ${err.message}`,
              input.knownSecrets
            );
          }
        });
        return true;
      } catch (error) {
        stdinErrorDetail = redactSecretsFromText(
          `${stepLabel} stdin write threw: ${error instanceof Error ? error.message : String(error)}`,
          input.knownSecrets
        );
        return false;
      }
    };

    const timer = setTimeout(() => {
      finish({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: true,
        exitCode: null,
        errorCode: "DOC_MCP_HANDSHAKE_TIMEOUT",
        summary: `Timed out after ${input.timeoutMs}ms waiting for MCP stdio ${phase === "initialize" ? "initialize" : "tools/list"} response.`,
        evidence: buildStderrEvidence(),
        remediation:
          "Verify the stdio MCP bridge speaks newline-delimited JSON-RPC 2.0 (initialize, notifications/initialized, tools/list)."
      });
    }, input.timeoutMs);
    timer.unref?.();

    // Register stdin error handler BEFORE any write so early child exit / EPIPE never crashes CLI.
    child.stdin?.on("error", (err) => {
      stdinErrorDetail = redactSecretsFromText(
        `stdin error (${(err as NodeJS.ErrnoException).code ?? "UNKNOWN"}): ${err.message}`,
        input.knownSecrets
      );
    });

    child.on("error", (err) => {
      const errCode = (err as NodeJS.ErrnoException).code;
      const isNotFound = errCode === "ENOENT";
      finish({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: isNotFound ? "DOC_MCP_EXECUTABLE_NOT_FOUND" : "DOC_MCP_SPAWN_FAILED",
        summary: isNotFound
          ? `Antigravity stdio MCP bridge executable not found: "${executable}".`
          : `Failed to spawn Antigravity stdio MCP bridge "${executable}": ${redactSecretsFromText(err.message, input.knownSecrets)}`,
        evidence: { transport: "stdio", command: executable, spawnCode: errCode ?? null },
        remediation:
          "Install the Antigravity MCP bridge and verify the quoted executable path in --antigravity-cmd / FACTORY_ANTIGRAVITY_BRIDGE_CMD."
      });
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrTruncated) {
        return;
      }
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const chunkBytes = Buffer.byteLength(text, "utf8");
      if (stderrBytes + chunkBytes > MAX_MCP_STDERR_BYTES) {
        const remaining = Math.max(0, MAX_MCP_STDERR_BYTES - stderrBytes);
        stderrText += Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8");
        stderrBytes = MAX_MCP_STDERR_BYTES;
        stderrTruncated = true;
      } else {
        stderrText += text;
        stderrBytes += chunkBytes;
      }
    });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) {
        return;
      }
      stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes > MAX_MCP_STDOUT_BYTES) {
        finish({
          id: "antigravity_mcp",
          name: "Antigravity MCP Bridge Handshake",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_MCP_RESPONSE_TOO_LARGE",
          summary: `MCP stdio stdout exceeded maximum allowed buffer of ${MAX_MCP_STDOUT_BYTES} bytes.`,
          evidence: buildStderrEvidence(),
          remediation: "Ensure the MCP stdio bridge writes only concise JSON-RPC 2.0 messages to stdout and sends logs to stderr."
        });
        return;
      }

      stdoutBuffer += chunk;
      const lines = stdoutBuffer.replace(/\r\n/g, "\n").split("\n");
      stdoutBuffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        if (settled) {
          return;
        }
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            finish({
              id: "antigravity_mcp",
              name: "Antigravity MCP Bridge Handshake",
              required: true,
              status: "FAIL",
              executed: true,
              exitCode: 1,
              errorCode: "DOC_MCP_MALFORMED_JSONRPC",
              summary: `MCP stdio bridge emitted malformed JSON on stdout during ${phase}.`,
              evidence: {
                ...buildStderrEvidence(),
                stdoutLinePreview: redactPreview(trimmed, input.knownSecrets)
              },
              remediation: "MCP stdio servers must emit valid newline-delimited JSON-RPC 2.0 on stdout (redirect logs to stderr)."
            });
            return;
          }
          continue;
        }

        if (!isPlainObject(parsed)) {
          finish({
            id: "antigravity_mcp",
            name: "Antigravity MCP Bridge Handshake",
            required: true,
            status: "FAIL",
            executed: true,
            exitCode: 1,
            errorCode: "DOC_MCP_INVALID_JSONRPC",
            summary: `MCP stdio bridge emitted a non-object JSON value on stdout during ${phase}.`,
            evidence: buildStderrEvidence()
          });
          return;
        }

        // Ignore server-initiated JSON-RPC notifications (no `id`).
        if (isJsonRpcNotification(parsed)) {
          continue;
        }

        if (phase === "initialize") {
          if (parsed["id"] !== 1) {
            continue;
          }
          const validInit = validateInitializeEnvelope(parsed, 1, input.knownSecrets);
          if (!validInit.ok) {
            finish({
              id: "antigravity_mcp",
              name: "Antigravity MCP Bridge Handshake",
              required: true,
              status: "FAIL",
              executed: true,
              exitCode: 1,
              errorCode: validInit.errorCode,
              summary: validInit.reason,
              evidence: buildStderrEvidence(),
              remediation: "Check Antigravity MCP server protocol compatibility and logs."
            });
            return;
          }

          initInfo = validInit.value;
          phase = "tools_list";

          // Complete MCP initialization sequence: send notifications/initialized then tools/list (id=2).
          safeWriteStdin(
            { jsonrpc: "2.0", method: "notifications/initialized" },
            "notifications/initialized"
          );
          safeWriteStdin(
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
            "tools/list"
          );
          continue;
        }

        if (phase === "tools_list") {
          if (parsed["id"] !== 2) {
            continue;
          }
          const validTools = validateToolsListEnvelope(parsed, 2, input.knownSecrets);
          if (!validTools.ok) {
            finish({
              id: "antigravity_mcp",
              name: "Antigravity MCP Bridge Handshake",
              required: true,
              status: "FAIL",
              executed: true,
              exitCode: 1,
              errorCode: validTools.errorCode,
              summary: validTools.reason,
              evidence: buildStderrEvidence(),
              remediation: "Ensure the MCP stdio server responds to tools/list with a valid result.tools array."
            });
            return;
          }

          finish({
            id: "antigravity_mcp",
            name: "Antigravity MCP Bridge Handshake",
            required: true,
            status: "PASS",
            executed: true,
            exitCode: 0,
            summary: `MCP stdio handshake succeeded (protocol=${initInfo?.protocolVersion ?? "unknown"}, tools=${validTools.value.toolCount}).`,
            evidence: {
              transport: "stdio",
              command: executable,
              argCount: args.length,
              protocolVersion: initInfo?.protocolVersion ?? null,
              serverInfo: initInfo?.serverInfo ?? null,
              capabilities: initInfo?.capabilities ?? null,
              discoveredToolCount: validTools.value.toolCount,
              toolNamesSample: validTools.value.toolNamesSample
            }
          });
          return;
        }
      }
    });

    // Listen on `close` (after stdout/stderr flush) so premature exits always capture final diagnostics.
    child.on("close", (code, signal) => {
      if (!settled) {
        finish({
          id: "antigravity_mcp",
          name: "Antigravity MCP Bridge Handshake",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: code,
          errorCode: "DOC_MCP_PREMATURE_EXIT",
          summary: `Antigravity stdio MCP bridge exited prematurely during ${phase} (code=${String(code)}${signal ? `, signal=${signal}` : ""})${stdinErrorDetail ? `; ${stdinErrorDetail}` : ""}.`,
          evidence: {
            ...buildStderrEvidence(),
            signal: signal ?? null
          },
          remediation:
            "Inspect stderr output and verify the Antigravity MCP bridge stays running to complete initialize + tools/list."
        });
      }
    });

    safeWriteStdin(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_SUPPORTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: MCP_CLIENT_INFO
        }
      },
      "initialize"
    );
  });
}

async function probePostgres(input: {
  readonly config: FactoryConfig | undefined;
  readonly secretStores: SecretStoreRegistry;
  readonly migrationsDir: string;
  readonly skipDb: boolean;
}): Promise<{
  readonly postgresCheck: DoctorCheckResult;
  readonly rolePostureCheck: DoctorCheckResult;
}> {
  const requireLeastPrivilegeRole = input.config?.database.requireLeastPrivilegeRole === true;

  if (input.skipDb) {
    return {
      postgresCheck: {
        id: "postgres",
        name: "PostgreSQL Control Plane DB",
        required: true,
        status: "NOT_VERIFIED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_DB_SKIPPED",
        summary: "PostgreSQL check skipped via --skip-db (NOT_VERIFIED; never treated as PASS).",
        remediation:
          "Re-run `factory doctor` without --skip-db once FACTORY_DATABASE_URL is configured."
      },
      rolePostureCheck: {
        id: "postgres_roles",
        name: "PostgreSQL Least-Privilege Roles & Profiles",
        required: requireLeastPrivilegeRole,
        status: "NOT_VERIFIED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_DB_SKIPPED",
        summary:
          "PostgreSQL role privilege and profile check skipped via --skip-db (NOT_VERIFIED).",
        remediation:
          "Re-run `factory doctor` without --skip-db to inspect migrator/runtime/readonly roles."
      }
    };
  }

  if (input.config === undefined) {
    return {
      postgresCheck: {
        id: "postgres",
        name: "PostgreSQL Control Plane DB",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_DB_CONFIG_MISSING",
        summary: "Cannot test PostgreSQL because Factory configuration failed to load.",
        remediation:
          "Fix configuration and set FACTORY_DATABASE_URL (or discrete database credentials via SecretRef)."
      },
      rolePostureCheck: {
        id: "postgres_roles",
        name: "PostgreSQL Least-Privilege Roles & Profiles",
        required: false,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_DB_CONFIG_MISSING",
        summary: "Cannot inspect PostgreSQL role profiles because Factory configuration failed to load.",
        remediation:
          "Fix configuration and configure separate migrator/runtime/readonly database profiles."
      }
    };
  }

  const dbCfg = input.config.database;
  const knownDbSecrets: (RedactedSecret | string)[] = [];
  const collectKnownDbSecret = (
    ref: typeof dbCfg.urlSecretRef,
    configPath: string
  ): RedactedSecret | undefined => {
    if (ref === undefined) {
      return undefined;
    }
    const resolved = input.secretStores.resolve(ref, configPath, "control_plane_db");
    if (resolved.secret !== undefined) {
      knownDbSecrets.push(resolved.secret);
      return resolved.secret;
    }
    return undefined;
  };

  collectKnownDbSecret(dbCfg.urlSecretRef, "database.urlSecretRef");
  collectKnownDbSecret(dbCfg.migrationUrlSecretRef, "database.migrationUrlSecretRef");
  collectKnownDbSecret(dbCfg.readOnlyUrlSecretRef, "database.readOnlyUrlSecretRef");
  collectKnownDbSecret(dbCfg.passwordSecretRef, "database.passwordSecretRef");

  // Inspect connection profile separation and unsafe fallback configuration (zero secrets exposed).
  const runtimeRefLabel = formatSecretRef(dbCfg.urlSecretRef) ?? null;
  const migratorRefLabel = formatSecretRef(dbCfg.migrationUrlSecretRef) ?? null;
  const readonlyRefLabel = formatSecretRef(dbCfg.readOnlyUrlSecretRef) ?? null;

  const profileConfigIssues: string[] = [];
  if (runtimeRefLabel !== null && migratorRefLabel !== null && runtimeRefLabel === migratorRefLabel) {
    profileConfigIssues.push(
      "database.migrationUrlSecretRef reuses database.urlSecretRef (migrator and runtime must use distinct credentials)."
    );
  }
  if (runtimeRefLabel !== null && readonlyRefLabel !== null && runtimeRefLabel === readonlyRefLabel) {
    profileConfigIssues.push(
      "database.readOnlyUrlSecretRef reuses database.urlSecretRef (readonly and runtime must use distinct credentials)."
    );
  }
  if (
    migratorRefLabel !== null &&
    readonlyRefLabel !== null &&
    migratorRefLabel === readonlyRefLabel
  ) {
    profileConfigIssues.push(
      "database.readOnlyUrlSecretRef reuses database.migrationUrlSecretRef (readonly and migrator must use distinct credentials)."
    );
  }
  if (migratorRefLabel === null) {
    profileConfigIssues.push(
      "database.migrationUrlSecretRef is not configured (migrator profile falls back to legacy runtime credential when requireLeastPrivilegeRole=false)."
    );
  }
  if (readonlyRefLabel === null) {
    profileConfigIssues.push(
      "database.readOnlyUrlSecretRef is not configured (readonly profile falls back to legacy runtime credential when requireLeastPrivilegeRole=false)."
    );
  }

  let runtimeProfileResolution: ReturnType<typeof resolveDatabaseProfileConnectionInfo>["resolution"] | null =
    null;
  let readonlyProfileResolution: ReturnType<typeof resolveDatabaseProfileConnectionInfo>["resolution"] | null =
    null;
  let migratorProfileResolution: ReturnType<typeof resolveDatabaseProfileConnectionInfo>["resolution"] | null =
    null;

  try {
    runtimeProfileResolution = resolveDatabaseProfileConnectionInfo(input.config, "runtime").resolution;
  } catch {
    runtimeProfileResolution = null;
  }
  try {
    readonlyProfileResolution = resolveDatabaseProfileConnectionInfo(input.config, "readonly").resolution;
  } catch {
    readonlyProfileResolution = null;
  }
  try {
    migratorProfileResolution = resolveDatabaseProfileConnectionInfo(input.config, "migrator").resolution;
  } catch {
    migratorProfileResolution = null;
  }

  const connectionProfilesEvidence = {
    requireLeastPrivilegeRole,
    sslMode: dbCfg.sslMode ?? "default",
    runtime: {
      configured: dbCfg.urlSecretRef !== undefined || dbCfg.host !== undefined,
      secretRef: runtimeRefLabel,
      usedLegacyFallback: runtimeProfileResolution?.usedLegacyFallback ?? false
    },
    migrator: {
      configured: dbCfg.migrationUrlSecretRef !== undefined,
      secretRef: migratorRefLabel,
      usedLegacyFallback: migratorProfileResolution?.usedLegacyFallback ?? dbCfg.migrationUrlSecretRef === undefined
    },
    readonly: {
      configured: dbCfg.readOnlyUrlSecretRef !== undefined,
      secretRef: readonlyRefLabel,
      usedLegacyFallback: readonlyProfileResolution?.usedLegacyFallback ?? dbCfg.readOnlyUrlSecretRef === undefined
    },
    unsafeFallbackOrSharingIssues: profileConfigIssues
  };

  let db: ReturnType<typeof createPostgresDatabaseFromConfig>;
  try {
    db = createPostgresDatabaseFromConfig(input.config, {
      secretStores: input.secretStores,
      connectionTimeoutMs: 5_000,
      roleProfile: "runtime"
    });
  } catch (error) {
    const detail = redactSecretsFromText(
      error instanceof Error ? error.message : "Database configuration invalid",
      knownDbSecrets
    );
    const underlyingCode =
      error instanceof FactoryConfigError
        ? error.issues[0]?.code ?? "CFG_INVALID_VALUE"
        : error instanceof RepositoryError
          ? error.code
          : "DB_CONFIG_INVALID";
    const isUnsafeFallbackError =
      requireLeastPrivilegeRole && profileConfigIssues.length > 0;
    return {
      postgresCheck: {
        id: "postgres",
        name: "PostgreSQL Control Plane DB",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: isUnsafeFallbackError ? "DOC_DB_UNSAFE_PROFILE_FALLBACK" : "DOC_DB_CONFIG_MISSING",
        summary: `PostgreSQL configuration or secret resolution failed: ${detail}`,
        evidence: { underlyingCode, connectionProfiles: connectionProfilesEvidence },
        remediation:
          "Configure database.urlSecretRef (e.g. env:FACTORY_DATABASE_URL) or discrete host/port/database/user/passwordSecretRef, plus distinct migrationUrlSecretRef and readOnlyUrlSecretRef when requireLeastPrivilegeRole=true."
      },
      rolePostureCheck: {
        id: "postgres_roles",
        name: "PostgreSQL Least-Privilege Roles & Profiles",
        required: requireLeastPrivilegeRole,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: isUnsafeFallbackError ? "DOC_DB_UNSAFE_PROFILE_FALLBACK" : "DOC_DB_CONFIG_MISSING",
        summary: `PostgreSQL role profile inspection blocked: ${detail}`,
        evidence: { underlyingCode, connectionProfiles: connectionProfilesEvidence },
        remediation:
          "Provision distinct factory_migrator, factory_runtime, and factory_readonly roles via scripts/provision-postgres-roles.sql and configure their separate SecretRefs."
      }
    };
  }

  try {
    // 1. Verify connectivity and authentication.
    let serverVersion: string;
    try {
      const ver = await db.query<{ version: string }>("SELECT version() AS version");
      serverVersion = firstLine(ver.rows[0]?.version ?? "PostgreSQL");
    } catch (error) {
      const detail = redactSecretsFromText(
        error instanceof Error ? error.message : "PostgreSQL connection failed",
        knownDbSecrets
      );
      const pgCode = error instanceof RepositoryError ? error.pgCode : undefined;
      const isAuthFailure =
        (pgCode !== undefined && pgCode.startsWith("28")) ||
        /password authentication failed|authentication failed|no pg_hba\.conf entry/i.test(detail);
      const isDbMissing = pgCode === "3D000";
      const errCode = isAuthFailure
        ? "DOC_DB_AUTH_FAILED"
        : isDbMissing
          ? "DOC_DB_DATABASE_NOT_FOUND"
          : "DOC_DB_CONNECTION_UNAVAILABLE";

      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: "BLOCKED",
          executed: true,
          exitCode: 1,
          errorCode: errCode,
          summary: isAuthFailure
            ? `PostgreSQL authentication failed: ${detail}`
            : isDbMissing
              ? `PostgreSQL target database does not exist: ${detail}`
              : `PostgreSQL connection unavailable: ${detail}`,
          evidence: {
            pgCode: pgCode ?? null,
            repositoryCode: error instanceof RepositoryError ? error.code : null,
            connectionProfiles: connectionProfilesEvidence
          },
          remediation: isAuthFailure
            ? "Verify PostgreSQL username/password in FACTORY_DATABASE_URL or database.passwordSecretRef."
            : isDbMissing
              ? "Create the target PostgreSQL database and then run `factory db migrate`."
              : "Start PostgreSQL (e.g. `docker compose -f docker-compose.dev.yml up -d`) and verify host/port reachability."
        },
        rolePostureCheck: {
          id: "postgres_roles",
          name: "PostgreSQL Least-Privilege Roles & Profiles",
          required: requireLeastPrivilegeRole,
          status: "BLOCKED",
          executed: false,
          exitCode: 1,
          errorCode: errCode,
          summary: `Cannot inspect PostgreSQL role privileges because database connection failed: ${detail}`,
          evidence: { connectionProfiles: connectionProfilesEvidence },
          remediation: "Restore PostgreSQL connectivity, then re-run `factory doctor`."
        }
      };
    }

    // 2. Read-only role posture inspection on runtime, optional readonly, and optional migrator profiles
    //    (strictly diagnostic — NEVER provisions roles or modifies the database).
    let runtimePosture: DatabaseRolePostureReport | null = null;
    let runtimePostureError: string | null = null;
    try {
      runtimePosture = await inspectDatabaseRolePosture(db);
    } catch (error) {
      runtimePostureError = redactSecretsFromText(
        error instanceof Error ? error.message : "Role posture inspection failed",
        knownDbSecrets
      );
    }

    let readonlyPosture: DatabaseRolePostureReport | null = null;
    let readonlyPostureError: string | null = null;
    if (
      dbCfg.readOnlyUrlSecretRef !== undefined &&
      readonlyRefLabel !== runtimeRefLabel
    ) {
      let roDb: ReturnType<typeof createPostgresDatabaseFromConfig> | undefined;
      try {
        roDb = createPostgresDatabaseFromConfig(input.config, {
          secretStores: input.secretStores,
          connectionTimeoutMs: 5_000,
          roleProfile: "readonly"
        });
        readonlyPosture = await inspectDatabaseRolePosture(roDb);
      } catch (error) {
        readonlyPostureError = redactSecretsFromText(
          error instanceof Error ? error.message : "Read-only profile inspection failed",
          knownDbSecrets
        );
      } finally {
        if (roDb !== undefined) {
          await roDb.close();
        }
      }
    }

    let migratorPosture: DatabaseRolePostureReport | null = null;
    let migratorPostureError: string | null = null;
    let migratorHostEnvIsolated = false;
    if (
      dbCfg.migrationUrlSecretRef !== undefined &&
      migratorRefLabel !== runtimeRefLabel
    ) {
      const migratorSecretProbe = input.secretStores.resolve(
        dbCfg.migrationUrlSecretRef,
        "database.migrationUrlSecretRef",
        "control_plane_db"
      );
      if (migratorSecretProbe.secret === undefined) {
        // Runtime/readonly hosts intentionally omit migrator credentials; record cleanly without failing!
        migratorHostEnvIsolated = true;
      } else {
        let migDb: ReturnType<typeof createPostgresDatabaseFromConfig> | undefined;
        try {
          migDb = createPostgresDatabaseFromConfig(input.config, {
            secretStores: input.secretStores,
            connectionTimeoutMs: 5_000,
            roleProfile: "migrator"
          });
          migratorPosture = await inspectDatabaseRolePosture(migDb);
        } catch (error) {
          migratorPostureError = redactSecretsFromText(
            error instanceof Error ? error.message : "Migrator profile inspection failed",
            knownDbSecrets
          );
        } finally {
          if (migDb !== undefined) {
            await migDb.close();
          }
        }
      }
    }

    const buildRolePostureCheck = (): DoctorCheckResult => {
      const roleEvidence = {
        connectionProfiles: connectionProfilesEvidence,
        runtimeRolePosture: runtimePosture,
        runtimeRolePostureError: runtimePostureError,
        readonlyRolePosture: readonlyPosture,
        readonlyRolePostureError: readonlyPostureError,
        migratorRolePosture: migratorPosture,
        migratorRolePostureError: migratorPostureError,
        migratorHostEnvIsolated
      };

      const blockingProblems: { readonly code: string; readonly detail: string }[] = [];
      if (profileConfigIssues.length > 0) {
        blockingProblems.push({
          code: "DOC_DB_UNSAFE_PROFILE_FALLBACK",
          detail: profileConfigIssues.join(" ")
        });
      }
      if (runtimePostureError !== null) {
        blockingProblems.push({
          code: "DOC_DB_ROLE_INSPECTION_FAILED",
          detail: `Runtime role posture query failed: ${runtimePostureError}`
        });
      } else if (runtimePosture !== null && !runtimePosture.leastPrivilegeRuntimeCompliant) {
        blockingProblems.push({
          code: "DOC_DB_OVERPRIVILEGED_ROLE",
          detail: `Runtime DB role "${runtimePosture.currentUser}" violates DB-HARDEN-01 least privilege: ${runtimePosture.violationsForRuntime.join("; ")}.`
        });
      }
      if (readonlyPostureError !== null) {
        blockingProblems.push({
          code: "DOC_DB_READONLY_PROFILE_UNAVAILABLE",
          detail: `Read-only profile verification failed: ${readonlyPostureError}`
        });
      } else if (readonlyPosture !== null && !readonlyPosture.leastPrivilegeReadOnlyCompliant) {
        blockingProblems.push({
          code: "DOC_DB_READONLY_ROLE_OVERPRIVILEGED",
          detail: `Read-only DB role "${readonlyPosture.currentUser}" violates DB-HARDEN-01 read-only restriction: ${readonlyPosture.violationsForReadOnly.join("; ")}.`
        });
      }
      if (migratorPostureError !== null) {
        blockingProblems.push({
          code: "DOC_DB_MIGRATOR_PROFILE_UNAVAILABLE",
          detail: `Migrator profile verification failed: ${migratorPostureError}`
        });
      } else if (migratorPosture !== null && !migratorPosture.migratorRoleCompliant) {
        blockingProblems.push({
          code: "DOC_DB_MIGRATOR_OVERPRIVILEGED",
          detail: `Migrator DB role "${migratorPosture.currentUser}" has unexpected server-admin privileges: ${migratorPosture.violationsForMigrator.join("; ")}.`
        });
      }

      if (blockingProblems.length === 0) {
        return {
          id: "postgres_roles",
          name: "PostgreSQL Least-Privilege Roles & Profiles",
          required: requireLeastPrivilegeRole,
          status: "PASS",
          executed: true,
          exitCode: 0,
          summary: `Verified DB-HARDEN-01 least-privilege PostgreSQL posture (runtime="${runtimePosture?.currentUser ?? "unknown"}", readonly="${readonlyPosture?.currentUser ?? "not-inspected"}", schemaOwner="${runtimePosture?.schemaOwner ?? "unknown"}", migratorHostEnvIsolated=${String(migratorHostEnvIsolated)}).`,
          evidence: roleEvidence
        };
      }

      const primary = blockingProblems[0]!;
      return {
        id: "postgres_roles",
        name: "PostgreSQL Least-Privilege Roles & Profiles",
        required: requireLeastPrivilegeRole,
        status: requireLeastPrivilegeRole ? "BLOCKED" : "NOT_VERIFIED",
        executed: true,
        exitCode: requireLeastPrivilegeRole ? 1 : 0,
        errorCode: primary.code,
        summary: requireLeastPrivilegeRole
          ? `DB-HARDEN-01 enforcement BLOCKED: ${blockingProblems.map((p) => p.detail).join(" | ")}`
          : `Least-privilege DB hardening not active (requireLeastPrivilegeRole=false): ${blockingProblems.map((p) => p.detail).join(" | ")}`,
        evidence: roleEvidence,
        remediation:
          "Provision separate factory_migrator, factory_runtime, and factory_readonly roles via scripts/provision-postgres-roles.sql, bind separate SecretRefs (database.migrationUrlSecretRef, database.urlSecretRef, database.readOnlyUrlSecretRef), and set database.requireLeastPrivilegeRole: true for staging/production."
      };
    };

    const rolePostureCheck = buildRolePostureCheck();

    // 3. Read-only migration verification (NEVER auto-migrates; NEVER swallows migration query errors).
    let inspection;
    try {
      inspection = await inspectMigrationStatus(db, {
        migrationsDir: input.migrationsDir,
        requiredVersions: MANDATORY_SCHEMA_MIGRATIONS
      });
    } catch (error) {
      const detail = redactSecretsFromText(
        error instanceof Error ? error.message : "Migration inspection failed",
        knownDbSecrets
      );
      const isDirMissing =
        error instanceof RepositoryError && error.code === "DB_MIGRATION_DIR_NOT_FOUND";
      const pgCode = error instanceof RepositoryError ? error.pgCode : undefined;
      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: isDirMissing ? "BLOCKED" : "FAIL",
          executed: true,
          exitCode: 1,
          errorCode: isDirMissing
            ? "DOC_DB_MIGRATIONS_DIR_MISSING"
            : "DOC_DB_MIGRATION_QUERY_FAILED",
          summary: `Connected to PostgreSQL (${serverVersion}), but migration verification failed: ${detail}`,
          evidence: {
            serverVersion,
            migrationsDir: input.migrationsDir,
            pgCode: pgCode ?? null,
            repositoryCode: error instanceof RepositoryError ? error.code : null,
            connectionProfiles: connectionProfilesEvidence,
            runtimeRolePosture: runtimePosture
          },
          remediation: isDirMissing
            ? "Pass --migrations-dir pointing to the repository migrations/ directory."
            : "Inspect PostgreSQL permissions and schema_migrations integrity, then re-run `factory doctor`."
        },
        rolePostureCheck
      };
    }

    if (inspection.missingRequiredOnDisk.length > 0) {
      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_DB_MIGRATION_FILES_MISSING",
          summary: `Mandatory migration file(s) missing from "${inspection.migrationsDir}": ${inspection.missingRequiredOnDisk.join(", ")}.`,
          evidence: {
            serverVersion,
            ...inspection,
            connectionProfiles: connectionProfilesEvidence,
            runtimeRolePosture: runtimePosture
          },
          remediation: "Restore the required migrations/*.sql files from the repository baseline."
        },
        rolePostureCheck
      };
    }

    if (!inspection.schemaMigrationsTableExists) {
      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: "BLOCKED",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_DB_MIGRATIONS_UNINITIALIZED",
          summary: `Connected to PostgreSQL (${serverVersion}), but schema_migrations is missing (0/${inspection.expectedVersions.length} migrations applied).`,
          evidence: {
            serverVersion,
            ...inspection,
            connectionProfiles: connectionProfilesEvidence,
            runtimeRolePosture: runtimePosture
          },
          remediation:
            "Run `factory db migrate` (using migrator profile) to initialize the Control Plane schema (doctor never auto-migrates)."
        },
        rolePostureCheck
      };
    }

    if (inspection.checksumMismatches.length > 0) {
      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_DB_MIGRATION_CHECKSUM_MISMATCH",
          summary: `Connected to PostgreSQL (${serverVersion}), but applied migration checksum mismatch detected for: ${inspection.checksumMismatches.map((m) => m.version).join(", ")}.`,
          evidence: {
            serverVersion,
            ...inspection,
            connectionProfiles: connectionProfilesEvidence,
            runtimeRolePosture: runtimePosture
          },
          remediation:
            "Do not edit previously applied migration files; reconcile migration checksums before proceeding."
        },
        rolePostureCheck
      };
    }

    if (inspection.unknownAppliedVersions.length > 0) {
      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: "FAIL",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_DB_MIGRATION_INCOMPATIBLE",
          summary: `Connected to PostgreSQL (${serverVersion}), but database contains unrecognized/incompatible applied migration version(s): ${inspection.unknownAppliedVersions.join(", ")}.`,
          evidence: {
            serverVersion,
            ...inspection,
            connectionProfiles: connectionProfilesEvidence,
            runtimeRolePosture: runtimePosture
          },
          remediation: "Verify the database matches this Factory version's migrations directory."
        },
        rolePostureCheck
      };
    }

    if (inspection.missingVersions.length > 0) {
      return {
        postgresCheck: {
          id: "postgres",
          name: "PostgreSQL Control Plane DB",
          required: true,
          status: "BLOCKED",
          executed: true,
          exitCode: 1,
          errorCode: "DOC_DB_MIGRATIONS_PENDING",
          summary: `Connected to PostgreSQL (${serverVersion}), but ${inspection.missingVersions.length} required migration(s) are not yet applied: ${inspection.missingVersions.join(", ")}.`,
          evidence: {
            serverVersion,
            ...inspection,
            connectionProfiles: connectionProfilesEvidence,
            runtimeRolePosture: runtimePosture
          },
          remediation:
            "Run `factory db migrate` (using migrator profile) to apply pending migrations (doctor never auto-migrates)."
        },
        rolePostureCheck
      };
    }

    return {
      postgresCheck: {
        id: "postgres",
        name: "PostgreSQL Control Plane DB",
        required: true,
        status: "PASS",
        executed: true,
        exitCode: 0,
        summary: `Connected to PostgreSQL (${serverVersion}, role="${runtimePosture?.currentUser ?? "unknown"}"); all ${inspection.appliedVersions.length} required migration(s) verified with matching SHA-256 checksums.`,
        evidence: {
          serverVersion,
          migrationsDir: inspection.migrationsDir,
          appliedMigrations: inspection.appliedVersions,
          expectedMigrations: inspection.expectedVersions,
          checksumsVerified: true,
          connectionProfiles: connectionProfilesEvidence,
          runtimeRolePosture: runtimePosture
        }
      },
      rolePostureCheck
    };
  } finally {
    await db.close();
  }
}

/**
 * Executes real target-machine environment checks for `factory doctor` (FCT-P0-11):
 * - Git & .NET CLI real executable probes
 * - PostgreSQL real connection & read-only schema_migrations + SHA-256 checksum verification
 * - REAL `Unity.exe -batchmode -quit -projectPath <valid-path> -logFile <temp-log>` execution
 * - REAL Antigravity MCP bridge JSON-RPC initialize + notifications/initialized + tools/list handshake
 * - Android toolchain (`ANDROID_HOME`/`ANDROID_SDK_ROOT`, `adb`, `java`)
 *
 * Missing or broken dependencies ALWAYS produce truthful `BLOCKED`, `FAIL`, or `NOT_VERIFIED`,
 * NEVER fabricated PASS.
 */
export async function runFactoryDoctor(options: RunDoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const secretStores =
    options.secretStores ?? new SecretStoreRegistry([new EnvSecretStore(env)]);
  const migrationsDir = resolve(options.migrationsDir ?? resolveDefaultMigrationsDir());
  const mcpTimeoutMs = boundTimeoutMs(options.mcpTimeoutMs);
  const runner = new ChildProcessCommandRunner();
  const checks: DoctorCheckResult[] = [];

  // 0. Load configuration using the exact supplied env & secretStores (global stage only).
  let loaded: LoadedFactoryConfig | undefined;
  let config: FactoryConfig | undefined;
  try {
    loaded = loadFactoryConfig({
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      env,
      secretStores,
      stages: ["global"]
    });
    config = loaded.config;
    checks.push({
      id: "config",
      name: "Factory Configuration",
      required: true,
      status: "PASS",
      executed: true,
      exitCode: 0,
      summary: loaded.configPath
        ? `Loaded configuration from "${loaded.configPath}" (reviewGate.mode=${config.reviewGate.mode}).`
        : `Loaded working-default + env configuration (no YAML config file specified; reviewGate.mode=${config.reviewGate.mode}).`,
      evidence: {
        configPath: loaded.configPath ?? null,
        reviewGateMode: config.reviewGate.mode,
        mvpConcurrency: config.paths.mvpConcurrency
      }
    });
  } catch (error) {
    const detail = redactSecretsFromText(error instanceof Error ? error.message : "config error");
    checks.push({
      id: "config",
      name: "Factory Configuration",
      required: true,
      status: "BLOCKED",
      executed: true,
      exitCode: 1,
      errorCode: "DOC_CONFIG_INVALID",
      summary: `Configuration validation failed: ${detail}`,
      remediation:
        "Copy factory.config.example.yaml to factory.config.yaml, supply secrets via env/vault SecretRefs, and pass --config."
    });
  }

  // 1. Git executable probe
  const gitProbe = await runner.run("git", ["--version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  checks.push({
    id: "git",
    name: "Git CLI",
    required: true,
    status: gitProbe.executed && gitProbe.exitCode === 0 ? "PASS" : "BLOCKED",
    executed: gitProbe.executed,
    exitCode: gitProbe.exitCode,
    ...(gitProbe.exitCode !== 0 ? { errorCode: "DOC_GIT_UNAVAILABLE" } : {}),
    summary:
      gitProbe.executed && gitProbe.exitCode === 0
        ? firstLine(gitProbe.stdout)
        : `Git CLI unavailable: ${gitProbe.spawnError ?? gitProbe.stderr.trim()}`,
    ...(gitProbe.exitCode !== 0 ? { remediation: "Install Git for Windows and ensure git.exe is on PATH." } : {})
  });

  // 2. dotnet CLI probe (for fast Roslyn precheck before authoritative Unity compile)
  const dotnetExe = config?.unity.dotnetExecutablePath ?? "dotnet";
  const dotnetProbe = await runner.run(dotnetExe, ["--version"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  checks.push({
    id: "dotnet",
    name: ".NET / Roslyn CLI (precheck)",
    required: false,
    status: dotnetProbe.executed && dotnetProbe.exitCode === 0 ? "PASS" : "NOT_VERIFIED",
    executed: dotnetProbe.executed,
    exitCode: dotnetProbe.exitCode,
    summary:
      dotnetProbe.executed && dotnetProbe.exitCode === 0
        ? `dotnet ${firstLine(dotnetProbe.stdout)} (precheck only; Unity batchmode remains authoritative)`
        : `dotnet CLI unavailable (${dotnetProbe.spawnError ?? "not on PATH"}); Roslyn prechecks will be marked NOT_VERIFIED.`,
    ...(dotnetProbe.exitCode !== 0
      ? { remediation: "Install .NET SDK or configure unity.dotnetExecutablePath for fast C# prechecks." }
      : {})
  });

  // 3. PostgreSQL real connectivity, read-only migration verification (0001..0009), and DB-HARDEN-01 role posture
  const pgProbe = await probePostgres({
    config,
    secretStores,
    migrationsDir,
    skipDb: options.skipDb === true
  });
  checks.push(pgProbe.postgresCheck, pgProbe.rolePostureCheck);

  // 4. REAL Unity Editor -batchmode -quit execution probe (never file-existence-only!)
  const unityExe = options.unityExecutablePath ?? config?.unity.executablePath ?? env["UNITY_EXECUTABLE_PATH"];
  const unityProject =
    options.unityProjectPath ?? config?.paths.unityProjectPath ?? env["FACTORY_UNITY_PROJECT_PATH"];

  if (unityExe === undefined || unityExe.trim().length === 0 || unityProject === undefined || unityProject.trim().length === 0) {
    checks.push({
      id: "unity_batchmode",
      name: "Unity Editor Batchmode (-batchmode -quit)",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      errorCode: "DOC_UNITY_NOT_CONFIGURED",
      summary:
        "Unity executable path and/or valid Unity project path is not configured; real Unity.exe -batchmode -quit check cannot run.",
      evidence: {
        unityExecutableConfigured: Boolean(unityExe && unityExe.trim().length > 0),
        unityProjectConfigured: Boolean(unityProject && unityProject.trim().length > 0)
      },
      remediation:
        "Set unity.executablePath (or UNITY_EXECUTABLE_PATH) and paths.unityProjectPath (or --unity-project <valid-unity-project>) and re-run `factory doctor`."
    });
  } else {
    const unityHook = new UnityBatchmodeCliHook(runner);
    const stageRes = await unityHook.runUnityCompile({
      unityExecutablePath: unityExe,
      unityProjectPath: unityProject,
      worktreePath: unityProject,
      timeoutMs: config?.unity.batchmodeTimeoutMs ?? 120_000,
      ...(config?.unity.logDirectory !== undefined ? { logDirectory: config.unity.logDirectory } : {}),
      errorSliceMaxBytes: config?.budgets.errorSliceMaxBytes ?? 4096,
      taskScope: []
    });

    const mappedStatus: DoctorCheckStatus =
      stageRes.outcome === "PASS"
        ? "PASS"
        : stageRes.outcome === "FAIL"
          ? "FAIL"
          : stageRes.outcome === "NOT_VERIFIED"
            ? "NOT_VERIFIED"
            : "BLOCKED";

    checks.push({
      id: "unity_batchmode",
      name: "Unity Editor Batchmode (-batchmode -quit)",
      required: true,
      status: mappedStatus,
      executed: stageRes.executed,
      exitCode: stageRes.exitCode,
      ...(stageRes.nonExecutionReason !== undefined
        ? { errorCode: `DOC_${stageRes.nonExecutionReason}` }
        : {}),
      summary: stageRes.reason,
      evidence: {
        unityExecutablePath: resolve(unityExe),
        unityProjectPath: resolve(unityProject),
        durationMs: stageRes.durationMs,
        nonExecutionReason: stageRes.nonExecutionReason ?? null,
        diagnostics: stageRes.diagnostics?.formattedPayload ?? null
      },
      ...(mappedStatus !== "PASS"
        ? {
            remediation:
              "Install the pinned Unity Editor version, point --unity-project to a valid Unity project containing ProjectSettings/ProjectVersion.txt, and confirm Unity.exe -batchmode -quit exits 0."
          }
        : {})
    });
  }

  // 5. REAL Antigravity MCP bridge handshake & capability discovery (H-06C & H-07)
  const transport = config?.providers.antigravity.bridgeTransport ?? "stdio";
  const bridgeEndpoint =
    config?.providers.antigravity.bridgeEndpoint ?? env["FACTORY_ANTIGRAVITY_BRIDGE_ENDPOINT"];
  const configuredStdioStructured: StructuredStdioCommand | undefined =
    config?.providers.antigravity.bridgeCommand !== undefined &&
    config.providers.antigravity.bridgeArgs !== undefined
      ? {
          executable: config.providers.antigravity.bridgeCommand,
          args: config.providers.antigravity.bridgeArgs
        }
      : undefined;
  const stdioCmd =
    options.antigravityStdioCommand ??
    (configuredStdioStructured === undefined ? config?.providers.antigravity.bridgeCommand : undefined) ??
    env["FACTORY_ANTIGRAVITY_BRIDGE_COMMAND"] ??
    env["FACTORY_ANTIGRAVITY_BRIDGE_CMD"];
  const structuredStdio = options.antigravityStdioCommandArgs ?? configuredStdioStructured;

  // Resolve configured authTokenSecretRef mandatorily whenever present (NEVER downgrade to unauthenticated).
  const mcpKnownSecrets: (RedactedSecret | string)[] = [];
  let mcpAuthSecret: RedactedSecret | undefined;
  let mcpAuthResolutionFailure: DoctorCheckResult | undefined;

  if (config?.providers.antigravity.authTokenSecretRef !== undefined) {
    const secretRefLabel = formatSecretRef(config.providers.antigravity.authTokenSecretRef);
    try {
      mcpAuthSecret = resolveConfiguredSecret(
        config.providers.antigravity.authTokenSecretRef,
        "providers.antigravity.authTokenSecretRef",
        "worker_antigravity",
        secretStores
      );
      mcpKnownSecrets.push(mcpAuthSecret);
    } catch (error) {
      const underlyingCode =
        error instanceof FactoryConfigError ? error.issues[0]?.code ?? "CFG_SECRET_NOT_FOUND" : "CFG_SECRET_NOT_FOUND";
      const detail = redactSecretsFromText(
        error instanceof Error ? error.message : "Failed to resolve MCP auth secret",
        mcpKnownSecrets
      );
      mcpAuthResolutionFailure = {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_MCP_AUTH_SECRET_UNRESOLVED",
        summary: `Configured Antigravity MCP authentication secret (${secretRefLabel ?? "authTokenSecretRef"}) could not be resolved; refusing unauthenticated fallback: ${detail}`,
        evidence: {
          transport,
          authTokenSecretRef: secretRefLabel ?? null,
          underlyingCode
        },
        remediation: `Supply a valid non-placeholder secret for ${secretRefLabel ?? "providers.antigravity.authTokenSecretRef"} in the environment or configured secret store.`
      };
    }
  }

  if (mcpAuthResolutionFailure !== undefined) {
    checks.push(mcpAuthResolutionFailure);
  } else if (transport === "http") {
    if (bridgeEndpoint === undefined || bridgeEndpoint.trim().length === 0) {
      checks.push({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_MCP_NOT_CONFIGURED",
        summary: 'Antigravity MCP transport is "http" but bridgeEndpoint is not configured.',
        remediation:
          "Set providers.antigravity.bridgeEndpoint (or FACTORY_ANTIGRAVITY_BRIDGE_ENDPOINT) and re-run `factory doctor`."
      });
    } else {
      checks.push(
        await probeAntigravityMcpStreamableHttp({
          endpoint: bridgeEndpoint.trim(),
          ...(mcpAuthSecret !== undefined ? { authSecret: mcpAuthSecret } : {}),
          knownSecrets: mcpKnownSecrets,
          timeoutMs: mcpTimeoutMs
        })
      );
    }
  } else if (transport === "sse") {
    if (bridgeEndpoint === undefined || bridgeEndpoint.trim().length === 0) {
      checks.push({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        errorCode: "DOC_MCP_NOT_CONFIGURED",
        summary: 'Antigravity MCP transport is "sse" but bridgeEndpoint is not configured.',
        remediation:
          "Set providers.antigravity.bridgeEndpoint (or FACTORY_ANTIGRAVITY_BRIDGE_ENDPOINT) and re-run `factory doctor`."
      });
    } else {
      checks.push(
        await probeAntigravityMcpLegacySse({
          endpoint: bridgeEndpoint.trim(),
          ...(mcpAuthSecret !== undefined ? { authSecret: mcpAuthSecret } : {}),
          knownSecrets: mcpKnownSecrets,
          timeoutMs: mcpTimeoutMs
        })
      );
    }
  } else if (structuredStdio !== undefined) {
    checks.push(
      await probeAntigravityMcpStdio({
        parsedCommand: validateStructuredStdioCommand(structuredStdio),
        env,
        knownSecrets: mcpKnownSecrets,
        timeoutMs: mcpTimeoutMs
      })
    );
  } else if (stdioCmd !== undefined && stdioCmd.trim().length > 0) {
    checks.push(
      await probeAntigravityMcpStdio({
        parsedCommand: parseBridgeCommandLine(stdioCmd),
        env,
        knownSecrets: mcpKnownSecrets,
        timeoutMs: mcpTimeoutMs
      })
    );
  } else {
    checks.push({
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      errorCode: "DOC_MCP_NOT_CONFIGURED",
      summary:
        "Antigravity MCP bridge is not configured (no stdio bridge command or HTTP/SSE bridgeEndpoint); real MCP handshake cannot run.",
      remediation:
        "Configure providers.antigravity.bridgeTransport=http|sse with bridgeEndpoint, or pass --antigravity-cmd / FACTORY_ANTIGRAVITY_BRIDGE_CMD for stdio handshake verification."
    });
  }

  // 6. Android toolchain readiness (FCT-P2-01: SDK, NDK, JDK, ADB, apksigner, jarsigner, Unity Android module)
  const androidSdk = env["ANDROID_HOME"] ?? env["ANDROID_SDK_ROOT"];
  const androidSdkExists = Boolean(androidSdk && existsSync(androidSdk));
  const androidNdk =
    env["ANDROID_NDK_HOME"] ??
    env["ANDROID_NDK_ROOT"] ??
    (androidSdkExists && existsSync(resolve(androidSdk!, "ndk"))
      ? resolve(androidSdk!, "ndk")
      : undefined);
  const androidNdkExists = Boolean(androidNdk && existsSync(androidNdk));
  const javaHome = env["JAVA_HOME"];
  const adbExe =
    androidSdkExists && existsSync(resolve(androidSdk!, "platform-tools", "adb.exe"))
      ? resolve(androidSdk!, "platform-tools", "adb.exe")
      : "adb";
  const adbProbe = await runner.run(adbExe, ["version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  const javaProbe = await runner.run("java", ["-version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  const jarsignerProbe = await runner.run("jarsigner", ["-help"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  const unityAndroidModulePath =
    unityExe && existsSync(resolve(unityExe, "..", "Data", "PlaybackEngines", "AndroidPlayer"))
      ? resolve(unityExe, "..", "Data", "PlaybackEngines", "AndroidPlayer")
      : null;

  const unityBatchmodeCheck = checks.find((c) => c.id === "unity_batchmode");
  const androidComponentStates = {
    unityEditor:
      unityBatchmodeCheck?.status === "PASS"
        ? "AVAILABLE"
        : unityExe && existsSync(unityExe)
          ? "NOT_VERIFIED"
          : "MISSING",
    unityAndroidModule:
      unityAndroidModulePath !== null
        ? unityBatchmodeCheck?.status === "PASS"
          ? "NOT_VERIFIED"
          : "NOT_VERIFIED"
        : "MISSING",
    androidSdk: androidSdkExists ? "AVAILABLE" : "MISSING",
    androidNdk: androidNdkExists ? "AVAILABLE" : "MISSING",
    jdk: javaProbe.executed && javaProbe.exitCode === 0 ? "AVAILABLE" : "MISSING",
    adb: adbProbe.executed && adbProbe.exitCode === 0 ? "AVAILABLE" : "MISSING",
    jarsigner: jarsignerProbe.executed && jarsignerProbe.exitCode === 0 ? "AVAILABLE" : "MISSING"
  } as const;

  const androidReady =
    androidComponentStates.androidSdk === "AVAILABLE" &&
    androidComponentStates.androidNdk === "AVAILABLE" &&
    androidComponentStates.jdk === "AVAILABLE" &&
    androidComponentStates.adb === "AVAILABLE" &&
    androidComponentStates.unityEditor === "AVAILABLE";

  checks.push({
    id: "android_toolchain",
    name: "Android Build Toolchain (Unity Android / SDK / NDK / JDK / ADB)",
    required: false,
    status: androidReady ? "PASS" : "BLOCKED",
    executed: adbProbe.executed || javaProbe.executed || jarsignerProbe.executed,
    exitCode: androidReady ? 0 : (adbProbe.exitCode ?? javaProbe.exitCode ?? null),
    summary: androidReady
      ? `Android toolchain verified (SDK=${androidSdk}, NDK=${androidNdk}, JDK, ADB); Unity Android build target still verified at build time via BuildPipeline.IsBuildTargetSupported.`
      : `Android toolchain incomplete (unityEditor=${androidComponentStates.unityEditor}, unityAndroidModule=${androidComponentStates.unityAndroidModule}, sdk=${androidComponentStates.androidSdk}, ndk=${androidComponentStates.androidNdk}, jdk=${androidComponentStates.jdk}, adb=${androidComponentStates.adb}).`,
    evidence: {
      componentStatuses: androidComponentStates,
      androidSdkRoot: androidSdk ?? null,
      androidNdkRoot: androidNdk ?? null,
      unityAndroidModulePath,
      javaHome: javaHome ?? null,
      adbExitCode: adbProbe.exitCode,
      javaExitCode: javaProbe.exitCode,
      jarsignerExitCode: jarsignerProbe.exitCode
    },
    ...(!androidReady
      ? {
          remediation:
            "Install Unity Editor + Android Build Support (SDK/NDK/OpenJDK) or configure UNITY_EXECUTABLE_PATH, ANDROID_HOME, ANDROID_NDK_HOME, JAVA_HOME, and adb before running internal Android APK/AAB builds (FCT-P2-01)."
        }
      : {})
  });

  const requiredFailed = checks.some((c) => c.required && c.status === "FAIL");
  const requiredBlocked = checks.some(
    (c) => c.required && (c.status === "BLOCKED" || c.status === "NOT_VERIFIED")
  );
  const overallStatus: DoctorReport["overallStatus"] = requiredFailed
    ? "FAIL"
    : requiredBlocked
      ? "BLOCKED"
      : "PASS";

  return {
    overallStatus,
    platform: `${process.platform}/${process.arch}`,
    nodeVersion: process.version,
    configPath: loaded?.configPath ?? null,
    checkedAt: new Date().toISOString(),
    checks
  };
}
