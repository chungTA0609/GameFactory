import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Codex, type CodexOptions, type Thread, type ThreadOptions } from "@openai/codex-sdk";
import { CodexAdapterError } from "./errors.js";
import type {
  CodexSdkClientAdapter,
  CodexSdkSessionHandle,
  CodexSdkStartSessionRequest,
  CodexSdkTurnInput
} from "./types.js";

export const INSTALLED_CODEX_SDK_PACKAGE = "@openai/codex-sdk" as const;
export const INSTALLED_CODEX_SDK_VERSION = "0.171.0" as const;

/**
 * Minimal OS/runtime environment allowlist forwarded to the Codex child process.
 * Prevents leaking unrelated Factory secrets (PostgreSQL URLs, signing passwords,
 * Antigravity tokens, third-party API keys) from `process.env`.
 */
const ALLOWED_BASE_ENV_KEYS_LOWER = new Set([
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
  "ssl_cert_file",
  "ssl_cert_dir",
  "node_extra_ca_certs"
]);

function buildFilteredChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  isolatedCodexHomeDir: string | null
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) {
      continue;
    }
    if (ALLOWED_BASE_ENV_KEYS_LOWER.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  if (isolatedCodexHomeDir !== null) {
    filtered["CODEX_HOME"] = isolatedCodexHomeDir;
  }
  return filtered;
}

type MutableCodexConfigValue =
  | string
  | number
  | boolean
  | MutableCodexConfigValue[]
  | { [key: string]: MutableCodexConfigValue };

type MutableCodexConfigObject = { [key: string]: MutableCodexConfigValue };

function buildMcpServersConfigOverride(
  approvedMcpServers: CodexSdkStartSessionRequest["approvedMcpServers"]
): MutableCodexConfigObject {
  const result: MutableCodexConfigObject = {};
  for (const [serverName, serverDef] of Object.entries(approvedMcpServers)) {
    const cleanName = serverName.trim();
    if (cleanName.length === 0) {
      continue;
    }
    const serverObj: MutableCodexConfigObject = {};
    for (const [k, v] of Object.entries(serverDef)) {
      if (Array.isArray(v)) {
        serverObj[k] = [...v];
      } else {
        serverObj[k] = v as string | number | boolean;
      }
    }
    result[cleanName] = serverObj;
  }
  return result;
}

/**
 * Official `@openai/codex-sdk@0.171.0` client wrapper isolating all SDK-specific types
 * and child-process configuration behind `CodexSdkClientAdapter`.
 *
 * Security & session-isolation guarantees:
 * - Always calls `codex.startThread()` (NEVER `resumeThread()` across tasks).
 * - Always sets `skipGitRepoCheck: false`, `networkAccessEnabled: false`, `webSearchMode: "disabled"`.
 * - Always sets `config.mcp_servers` explicitly (default `{}`) so global MCP servers and
 *   Antigravity are never mounted automatically.
 * - Passes a filtered minimal child `env` (never inheriting full `process.env`).
 * - In `api_key` mode, runs inside a task-scoped temporary `CODEX_HOME` directory and removes
 *   that temp directory on `dispose()` without touching the user's real `~/.codex/sessions`.
 */
export class OfficialCodexSdkClient implements CodexSdkClientAdapter {
  public readonly sdkPackageName = INSTALLED_CODEX_SDK_PACKAGE;
  public readonly sdkVersion = INSTALLED_CODEX_SDK_VERSION;

  public async startFreshSession(
    request: CodexSdkStartSessionRequest
  ): Promise<CodexSdkSessionHandle> {
    if (request.sandboxMode !== "workspace-write" && request.sandboxMode !== "read-only") {
      throw new CodexAdapterError(
        "CDX_UNSAFE_PERMISSIONS",
        "BLOCKED",
        "guardrail_violation",
        `Refused unsupported or overly permissive Codex sandboxMode "${String(request.sandboxMode)}"; only "workspace-write" or "read-only" is allowed.`
      );
    }

    let isolatedCodexHomeDir: string | null = null;
    if (request.authMode === "api_key") {
      isolatedCodexHomeDir = resolve(tmpdir(), `factory-codex-home-${randomUUID()}`);
      mkdirSync(isolatedCodexHomeDir, { recursive: true });
    }

    const baseEnv = request.baseEnv ?? process.env;
    const childEnv = buildFilteredChildEnv(baseEnv, isolatedCodexHomeDir);
    const mcpServersConfig = buildMcpServersConfigOverride(request.approvedMcpServers);

    const codexOptions: CodexOptions = {
      ...(request.codexPathOverride !== undefined
        ? { codexPathOverride: request.codexPathOverride }
        : {}),
      ...(request.baseUrl !== undefined ? { baseUrl: request.baseUrl } : {}),
      ...(request.apiKey !== undefined ? { apiKey: request.apiKey } : {}),
      config: {
        mcp_servers: mcpServersConfig
      },
      env: childEnv
    };

    const threadOptions: ThreadOptions = {
      model: request.model,
      sandboxMode: request.sandboxMode,
      workingDirectory: request.workingDirectory,
      skipGitRepoCheck: false,
      networkAccessEnabled: false,
      webSearchMode: "disabled",
      webSearchEnabled: false,
      approvalPolicy: "never",
      ...(request.modelReasoningEffort !== undefined
        ? { modelReasoningEffort: request.modelReasoningEffort }
        : {})
    };

    let thread: Thread | null;
    try {
      const codex = new Codex(codexOptions);
      thread = codex.startThread(threadOptions);
    } catch (error) {
      if (isolatedCodexHomeDir !== null && !request.preserveIsolatedCodexHome) {
        try {
          rmSync(isolatedCodexHomeDir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup error.
        }
      }
      throw error;
    }

    let disposed = false;
    const sessionPersistenceNote =
      isolatedCodexHomeDir !== null
        ? request.preserveIsolatedCodexHome
          ? `Isolated task CODEX_HOME preserved at "${isolatedCodexHomeDir}" (user ~/.codex/sessions untouched).`
          : "Isolated task CODEX_HOME directory removed after session disposal (user ~/.codex/sessions untouched)."
        : "codex_cli_login mode shares local CODEX_HOME; @openai/codex-sdk persists thread history under ~/.codex/sessions and exposes no session-deletion API. In-memory thread handle is released on disposal without deleting user sessions.";

    return {
      isolatedCodexHome: isolatedCodexHomeDir !== null,
      sessionPersistenceNote,
      getThreadId: () => (thread !== null ? thread.id : null),
      runStreamedTurn: async (turnInput: CodexSdkTurnInput): Promise<AsyncIterable<unknown>> => {
        if (disposed || thread === null) {
          throw new CodexAdapterError(
            "CDX_CANCELLED",
            "CANCELLED",
            "lease_or_recovery_error",
            "Cannot execute turn on a disposed Codex session."
          );
        }
        const streamed = await thread.runStreamed(turnInput.prompt, {
          outputSchema: turnInput.outputSchema,
          signal: turnInput.signal
        });
        return streamed.events;
      },
      dispose: async (): Promise<void> => {
        disposed = true;
        thread = null;
        if (isolatedCodexHomeDir !== null && !request.preserveIsolatedCodexHome) {
          try {
            rmSync(isolatedCodexHomeDir, { recursive: true, force: true });
          } catch {
            // Ignore cleanup failure on locked temp files.
          }
        }
      }
    };
  }
}
