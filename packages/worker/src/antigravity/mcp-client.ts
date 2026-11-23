import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { redactSecretsFromText } from "@game-factory/core";
import { classifyAntigravityMcpError } from "./errors.js";
import type {
  AntigravityMcpClientFactory,
  AntigravityMcpConnectRequest,
  AntigravityMcpSessionHandle,
  AntigravityMcpToolCallResult,
  DiscoveredMcpToolInfo
} from "./types.js";

export const INSTALLED_MCP_SDK_PACKAGE = "@modelcontextprotocol/sdk" as const;
export const INSTALLED_MCP_SDK_VERSION = "1.32.2" as const;
const MAX_STDERR_BYTES = 16 * 1024;

/**
 * Minimal OS/runtime env allowlist for the adapter-owned MCP bridge child process.
 * Prevents leaking unrelated Factory secrets (PostgreSQL URLs, Codex keys, Android signing keys).
 */
const ALLOWED_BRIDGE_BASE_ENV_LOWER = new Set([
  "path",
  "pathext",
  "systemroot",
  "windir",
  "comspec",
  "temp",
  "tmp",
  "tmpdir",
  "localappdata",
  "appdata",
  "userprofile",
  "homedrive",
  "homepath",
  "home",
  "term",
  "lang",
  "lc_all",
  "pythonutf8",
  "ssl_cert_file",
  "ssl_cert_dir",
  "agy_binary",
  "agy_model_priority",
  "agy_model_cooldown_seconds",
  "agy_model_max_retries"
]);

function buildFilteredBridgeEnv(request: AntigravityMcpConnectRequest): Record<string, string> {
  const sourceEnv = request.stdio.baseEnv ?? process.env;
  const filtered: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) {
      continue;
    }
    if (ALLOWED_BRIDGE_BASE_ENV_LOWER.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }

  // Ensure UTF-8 I/O on Windows Python stdio bridges.
  filtered["PYTHONUTF8"] = "1";
  filtered["PYTHONIOENCODING"] = "utf-8";

  // Bind bridge root explicitly to the authorized canonical worktree root.
  filtered["AGY_BRIDGE_ROOT"] = request.effectiveBridgeRoot;

  if (request.stdio.modelPriority !== undefined && request.stdio.modelPriority.length > 0) {
    filtered["AGY_MODEL_PRIORITY"] = request.stdio.modelPriority.join(",");
  }
  if (request.stdio.modelCooldownSeconds !== undefined) {
    filtered["AGY_MODEL_COOLDOWN_SECONDS"] = String(request.stdio.modelCooldownSeconds);
  }
  if (request.stdio.modelMaxRetries !== undefined) {
    filtered["AGY_MODEL_MAX_RETRIES"] = String(request.stdio.modelMaxRetries);
  }
  if (typeof request.stdio.agyBinary === "string" && request.stdio.agyBinary.trim().length > 0) {
    filtered["AGY_BINARY"] = request.stdio.agyBinary.trim();
  }
  if (request.authToken !== undefined && request.authToken.length > 0) {
    filtered["AGY_BRIDGE_AUTH_TOKEN"] = request.authToken;
  }

  return filtered;
}

function normalizeInputSchema(raw: unknown): {
  readonly schema: Readonly<Record<string, unknown>>;
  readonly requiredArgs: readonly string[];
  readonly optionalArgs: readonly string[];
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { schema: {}, requiredArgs: [], optionalArgs: [] };
  }
  const obj = raw as Record<string, unknown>;
  const props =
    typeof obj["properties"] === "object" &&
    obj["properties"] !== null &&
    !Array.isArray(obj["properties"])
      ? Object.keys(obj["properties"] as Record<string, unknown>)
      : [];
  const required = Array.isArray(obj["required"])
    ? obj["required"].filter((r): r is string => typeof r === "string")
    : [];
  const requiredSet = new Set(required);
  const optional = props.filter((p) => !requiredSet.has(p));
  return {
    schema: obj,
    requiredArgs: required,
    optionalArgs: optional
  };
}

function extractToolTextContent(rawResult: unknown): AntigravityMcpToolCallResult {
  if (typeof rawResult !== "object" || rawResult === null) {
    return { contentText: "", isError: false, structuredContent: undefined };
  }
  const obj = rawResult as {
    content?: unknown;
    isError?: unknown;
    structuredContent?: unknown;
  };
  const parts: string[] = [];
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        parts.push((block as { text: string }).text);
      }
    }
  }
  return {
    contentText: parts.join("\n"),
    isError: obj.isError === true,
    structuredContent: obj.structuredContent
  };
}

/**
 * Official `@modelcontextprotocol/sdk@1.32.2` stdio client factory.
 *
 * Spawns the configured bridge with explicit executable + argv array (`shell: false`),
 * piped bounded stderr diagnostics, filtered environment, real MCP `initialize` +
 * `notifications/initialized` handshake, `tools/list`, and `tools/call`.
 * Closes ONLY the adapter-owned child process on cleanup.
 */
export class OfficialAntigravityMcpClientFactory implements AntigravityMcpClientFactory {
  public readonly sdkPackageName = INSTALLED_MCP_SDK_PACKAGE;
  public readonly sdkVersion = INSTALLED_MCP_SDK_VERSION;

  public async connectStdio(
    request: AntigravityMcpConnectRequest
  ): Promise<AntigravityMcpSessionHandle> {
    const knownSecrets = request.knownSecrets ?? [];
    const env = buildFilteredBridgeEnv(request);

    const transport = new StdioClientTransport({
      command: request.stdio.executable,
      args: [...request.stdio.args],
      env,
      cwd: request.cwd,
      stderr: "pipe",
      maxBufferSize: 10 * 1024 * 1024
    });

    let stderrText = "";
    let stderrBytes = 0;
    const stderrStream = transport.stderr;
    if (stderrStream !== null) {
      stderrStream.on("data", (chunk: Buffer | string) => {
        if (stderrBytes >= MAX_STDERR_BYTES) {
          return;
        }
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const buf = Buffer.from(text, "utf8");
        if (buf.length <= remaining) {
          stderrText += text;
          stderrBytes += buf.length;
        } else {
          stderrText += `${buf.subarray(0, remaining).toString("utf8")}\n...[stderr truncated]`;
          stderrBytes = MAX_STDERR_BYTES;
        }
      });
    }

    const client = new Client(
      { name: "game-factory-antigravity-adapter", version: "0.1.0" },
      { capabilities: {} }
    );

    let closed = false;
    const safeClose = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await client.close();
      } catch {
        // Ignore close errors during teardown.
      }
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors.
      }
    };

    try {
      await client.connect(transport, {
        timeout: request.timeoutMs,
        ...(request.signal !== undefined ? { signal: request.signal } : {})
      });
    } catch (error) {
      await safeClose();
      throw classifyAntigravityMcpError(error, {
        callerAborted: request.signal?.aborted === true,
        knownSecrets
      });
    }

    return {
      transport: "stdio",
      protocolVersion: "mcp-sdk-negotiated",
      getServerVersion: () => {
        const info = client.getServerVersion();
        return {
          name: typeof info?.name === "string" ? info.name : null,
          version: typeof info?.version === "string" ? info.version : null
        };
      },
      getServerCapabilities: () => {
        const caps = client.getServerCapabilities();
        return caps !== undefined ? (caps as unknown as Readonly<Record<string, unknown>>) : null;
      },
      getStderrPreview: () => redactSecretsFromText(stderrText.trim(), knownSecrets),
      listTools: async (options = {}): Promise<readonly DiscoveredMcpToolInfo[]> => {
        const res = await client.listTools(undefined, {
          ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {})
        });
        return (res.tools ?? []).map((tool) => {
          const normalized = normalizeInputSchema(tool.inputSchema);
          return {
            name: tool.name,
            description: typeof tool.description === "string" ? tool.description : null,
            inputSchema: normalized.schema,
            requiredArgs: normalized.requiredArgs,
            optionalArgs: normalized.optionalArgs
          };
        });
      },
      callTool: async (
        name: string,
        args: Readonly<Record<string, unknown>>,
        options = {}
      ): Promise<AntigravityMcpToolCallResult> => {
        const raw = await client.callTool(
          { name, arguments: { ...args } },
          undefined,
          {
            ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {})
          }
        );
        return extractToolTextContent(raw);
      },
      close: safeClose
    };
  }
}
