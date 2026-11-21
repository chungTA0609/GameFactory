import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { classifyAntigravityMcpError } from "./errors.js";
import { OfficialAntigravityMcpClientFactory } from "./mcp-client.js";
import {
  ANTIGRAVITY_PRIMARY_TOOL_NAME,
  ANTIGRAVITY_WRITE_TOOL_NAMES,
  DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY,
  type AntigravityBridgeStdioConfig,
  type AntigravityCapabilityReport,
  type AntigravityMcpClientFactory,
  type AntigravityMcpSessionHandle,
  type AntigravitySmallTaskPolicy,
  type AntigravityVerificationLevel,
  type DiscoveredMcpToolInfo
} from "./types.js";

const REQUIRED_PRIMARY_TOOL_PROPERTIES = ["task", "file"] as const;
const EXPECTED_PRIMARY_TOOL_OPTIONAL_PROPERTIES = [
  "operation",
  "apply",
  "expected_diff",
  "edit_kind"
] as const;

function validatePrimaryToolSchema(tool: DiscoveredMcpToolInfo): {
  readonly valid: boolean;
  readonly issues: readonly string[];
} {
  const issues: string[] = [];
  const propsObj =
    typeof tool.inputSchema["properties"] === "object" &&
    tool.inputSchema["properties"] !== null &&
    !Array.isArray(tool.inputSchema["properties"])
      ? (tool.inputSchema["properties"] as Record<string, unknown>)
      : null;

  if (propsObj === null) {
    return { valid: false, issues: [`Tool "${tool.name}" inputSchema is missing a properties object.`] };
  }

  for (const prop of REQUIRED_PRIMARY_TOOL_PROPERTIES) {
    if (!(prop in propsObj)) {
      issues.push(`Tool "${tool.name}" inputSchema is missing required property "${prop}".`);
    }
  }
  for (const prop of EXPECTED_PRIMARY_TOOL_OPTIONAL_PROPERTIES) {
    if (!(prop in propsObj)) {
      issues.push(`Tool "${tool.name}" inputSchema is missing expected parameter "${prop}".`);
    }
  }

  return { valid: issues.length === 0, issues };
}

/**
 * Evaluates discovered MCP tools on an already-connected session and produces a complete
 * `AntigravityCapabilityReport` up to `TASK_POLICY_VERIFIED` (never claiming
 * `LIVE_EXECUTION_VERIFIED` from handshake/discovery alone).
 */
export async function inspectConnectedAntigravitySession(input: {
  readonly session: AntigravityMcpSessionHandle;
  readonly command: string | null;
  readonly argCount: number;
  readonly policy: AntigravitySmallTaskPolicy;
  readonly modelMaxRetries: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<AntigravityCapabilityReport> {
  const reachedLevels: AntigravityVerificationLevel[] = [
    "CONFIGURED",
    "PROCESS_AVAILABLE",
    "CONNECTED",
    "HANDSHAKE_VERIFIED"
  ];
  const blockers: string[] = [];
  const warnings: string[] = [];

  const serverInfo = input.session.getServerVersion();
  const serverCapabilities = input.session.getServerCapabilities();

  let discoveredTools: readonly DiscoveredMcpToolInfo[];
  try {
    discoveredTools = await input.session.listTools({
      timeoutMs: input.timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {})
    });
  } catch (error) {
    const classified = classifyAntigravityMcpError(error, {
      callerAborted: input.signal?.aborted === true
    });
    return {
      connectivityStatus: classified.resultStatus === "FAILED" ? "FAIL" : "BLOCKED",
      highestVerifiedLevel: "HANDSHAKE_VERIFIED",
      reachedLevels,
      transport: input.session.transport,
      command: input.command,
      argCount: input.argCount,
      protocolVersion: input.session.protocolVersion,
      serverInfo,
      serverCapabilities,
      discoveredTools: [],
      primaryToolAvailable: false,
      primaryToolSchemaValid: false,
      writeToolsAvailable: [],
      supportedOperations: [],
      limits: {
        maxReadBytes: input.policy.maxReadBytes,
        maxTaskChars: input.policy.maxTaskChars,
        maxLogicChangedLines: input.policy.maxLogicChangedLines,
        maxLogicEditFiles: input.policy.maxLogicEditFiles,
        maxWriteBytes: input.policy.maxWriteBytes,
        serverEnforcesReadLimit: true,
        serverEnforcesLogicLineLimit: false,
        clientEnforcesLogicLineLimit: true,
        persistentWriteRequiresSeparateTool: true
      },
      fileScopeBehavior: "AGY_BRIDGE_ROOT relative path containment + Factory P0-08 ScopeDiffGuardrails.",
      retryBehavior: `Bridge-internal AGY_MODEL_MAX_RETRIES=${input.modelMaxRetries}; Factory does not auto-retry uncertain writes.`,
      tokenTelemetryAvailable: false,
      hardTokenCapEnforceable: false,
      sessionIsolationNote:
        "bridge.py spawns a fresh `agy --sandbox -p=` subprocess per call (stateless model invocation), with process-local in-memory read cache cleared on writes.",
      blockers: [classified.message],
      warnings,
      errorCode: classified.code,
      stderrPreview: input.session.getStderrPreview() || null
    };
  }

  reachedLevels.push("TOOLS_DISCOVERED");

  const primaryTool = discoveredTools.find((t) => t.name === ANTIGRAVITY_PRIMARY_TOOL_NAME);
  const writeToolsAvailable = discoveredTools
    .filter((t) => (ANTIGRAVITY_WRITE_TOOL_NAMES as readonly string[]).includes(t.name))
    .map((t) => t.name);

  if (primaryTool === undefined) {
    blockers.push(
      `Required MCP tool "${ANTIGRAVITY_PRIMARY_TOOL_NAME}" was not discovered on server "${serverInfo.name ?? "unknown"}" (found: ${discoveredTools.map((t) => t.name).join(", ") || "none"}).`
    );
    return {
      connectivityStatus: "BLOCKED",
      highestVerifiedLevel: "TOOLS_DISCOVERED",
      reachedLevels,
      transport: input.session.transport,
      command: input.command,
      argCount: input.argCount,
      protocolVersion: input.session.protocolVersion,
      serverInfo,
      serverCapabilities,
      discoveredTools,
      primaryToolAvailable: false,
      primaryToolSchemaValid: false,
      writeToolsAvailable,
      supportedOperations: [],
      limits: {
        maxReadBytes: input.policy.maxReadBytes,
        maxTaskChars: input.policy.maxTaskChars,
        maxLogicChangedLines: input.policy.maxLogicChangedLines,
        maxLogicEditFiles: input.policy.maxLogicEditFiles,
        maxWriteBytes: input.policy.maxWriteBytes,
        serverEnforcesReadLimit: true,
        serverEnforcesLogicLineLimit: false,
        clientEnforcesLogicLineLimit: true,
        persistentWriteRequiresSeparateTool: true
      },
      fileScopeBehavior: "AGY_BRIDGE_ROOT relative path containment + Factory P0-08 ScopeDiffGuardrails.",
      retryBehavior: `Bridge-internal AGY_MODEL_MAX_RETRIES=${input.modelMaxRetries}.`,
      tokenTelemetryAvailable: false,
      hardTokenCapEnforceable: false,
      sessionIsolationNote:
        "bridge.py spawns a fresh `agy --sandbox -p=` subprocess per call (stateless model invocation).",
      blockers,
      warnings,
      errorCode: "AGY_TOOL_MISSING",
      stderrPreview: input.session.getStderrPreview() || null
    };
  }

  const schemaCheck = validatePrimaryToolSchema(primaryTool);
  if (!schemaCheck.valid) {
    blockers.push(...schemaCheck.issues);
    return {
      connectivityStatus: "BLOCKED",
      highestVerifiedLevel: "TOOLS_DISCOVERED",
      reachedLevels,
      transport: input.session.transport,
      command: input.command,
      argCount: input.argCount,
      protocolVersion: input.session.protocolVersion,
      serverInfo,
      serverCapabilities,
      discoveredTools,
      primaryToolAvailable: true,
      primaryToolSchemaValid: false,
      writeToolsAvailable,
      supportedOperations: [],
      limits: {
        maxReadBytes: input.policy.maxReadBytes,
        maxTaskChars: input.policy.maxTaskChars,
        maxLogicChangedLines: input.policy.maxLogicChangedLines,
        maxLogicEditFiles: input.policy.maxLogicEditFiles,
        maxWriteBytes: input.policy.maxWriteBytes,
        serverEnforcesReadLimit: true,
        serverEnforcesLogicLineLimit: false,
        clientEnforcesLogicLineLimit: true,
        persistentWriteRequiresSeparateTool: true
      },
      fileScopeBehavior: "AGY_BRIDGE_ROOT relative path containment + Factory P0-08 ScopeDiffGuardrails.",
      retryBehavior: `Bridge-internal AGY_MODEL_MAX_RETRIES=${input.modelMaxRetries}.`,
      tokenTelemetryAvailable: false,
      hardTokenCapEnforceable: false,
      sessionIsolationNote:
        "bridge.py spawns a fresh `agy --sandbox -p=` subprocess per call (stateless model invocation).",
      blockers,
      warnings,
      errorCode: "AGY_TOOL_SCHEMA_INVALID",
      stderrPreview: input.session.getStderrPreview() || null
    };
  }

  reachedLevels.push("SCHEMA_VERIFIED");
  reachedLevels.push("TASK_POLICY_VERIFIED");

  if (!writeToolsAvailable.includes("apply_patch")) {
    warnings.push(
      'Optional persistent-write tool "apply_patch" was not discovered; edit operations can produce dry-run diff proposals only.'
    );
  }
  warnings.push(
    "bridge.py v3 does not return token counts (input_tokens/output_tokens) or enforce the 5-changed-logic-line cap server-side; the Factory adapter enforces logic-line limits client-side and records token metrics as unknown."
  );

  return {
    connectivityStatus: "PASS",
    highestVerifiedLevel: "TASK_POLICY_VERIFIED",
    reachedLevels,
    transport: input.session.transport,
    command: input.command,
    argCount: input.argCount,
    protocolVersion: input.session.protocolVersion,
    serverInfo,
    serverCapabilities,
    discoveredTools,
    primaryToolAvailable: true,
    primaryToolSchemaValid: true,
    writeToolsAvailable,
    supportedOperations: ["read", "edit"],
    limits: {
      maxReadBytes: input.policy.maxReadBytes,
      maxTaskChars: input.policy.maxTaskChars,
      maxLogicChangedLines: input.policy.maxLogicChangedLines,
      maxLogicEditFiles: input.policy.maxLogicEditFiles,
      maxWriteBytes: input.policy.maxWriteBytes,
      serverEnforcesReadLimit: true,
      serverEnforcesLogicLineLimit: false,
      clientEnforcesLogicLineLimit: true,
      persistentWriteRequiresSeparateTool: true
    },
    fileScopeBehavior:
      "Server enforces relative path within AGY_BRIDGE_ROOT and blocks .git/.env/keys; Factory additionally enforces canonical worktree containment, symlink checks, task allowedPaths, ADR-08 Unity YAML prohibitions, and P0-08 ScopeDiffGuardrails.",
    retryBehavior: `Bridge-internal AGY_MODEL_MAX_RETRIES=${input.modelMaxRetries}; Factory does not auto-retry uncertain mutating calls and never falls back to Codex.`,
    tokenTelemetryAvailable: false,
    hardTokenCapEnforceable: false,
    sessionIsolationNote:
      "Each ask_agy call in bridge.py spawns a fresh `agy --sandbox -p=` subprocess (stateless model call). In-memory read cache is scoped to the adapter-owned bridge process lifetime and discarded on close().",
    blockers,
    warnings,
    errorCode: null,
    stderrPreview: input.session.getStderrPreview() || null
  };
}

/**
 * Performs a standalone, non-mutating real MCP capability check (handshake + tool discovery
 * + schema verification) without invoking any model or modifying any files.
 */
export async function inspectAntigravityBridgeCapabilities(input: {
  readonly stdio?: AntigravityBridgeStdioConfig;
  readonly worktreePath?: string;
  readonly policy?: Partial<AntigravitySmallTaskPolicy>;
  readonly authToken?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly knownSecrets?: readonly string[];
  readonly clientFactory?: AntigravityMcpClientFactory;
}): Promise<AntigravityCapabilityReport> {
  const effectivePolicy: AntigravitySmallTaskPolicy = {
    ...DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY,
    ...(input.policy ?? {})
  };
  const timeoutMs = input.timeoutMs ?? 15_000;

  if (input.stdio === undefined || input.stdio.executable.trim().length === 0) {
    return {
      connectivityStatus: "BLOCKED",
      highestVerifiedLevel: "NONE",
      reachedLevels: [],
      transport: "stdio",
      command: null,
      argCount: 0,
      protocolVersion: null,
      serverInfo: { name: null, version: null },
      serverCapabilities: null,
      discoveredTools: [],
      primaryToolAvailable: false,
      primaryToolSchemaValid: false,
      writeToolsAvailable: [],
      supportedOperations: [],
      limits: {
        maxReadBytes: effectivePolicy.maxReadBytes,
        maxTaskChars: effectivePolicy.maxTaskChars,
        maxLogicChangedLines: effectivePolicy.maxLogicChangedLines,
        maxLogicEditFiles: effectivePolicy.maxLogicEditFiles,
        maxWriteBytes: effectivePolicy.maxWriteBytes,
        serverEnforcesReadLimit: true,
        serverEnforcesLogicLineLimit: false,
        clientEnforcesLogicLineLimit: true,
        persistentWriteRequiresSeparateTool: true
      },
      fileScopeBehavior: "Not verified (stdio bridge not configured).",
      retryBehavior: "Not verified.",
      tokenTelemetryAvailable: false,
      hardTokenCapEnforceable: false,
      sessionIsolationNote: "Not verified.",
      blockers: ["Antigravity stdio MCP bridge executable is not configured."],
      warnings: [],
      errorCode: "AGY_CONFIG_INVALID",
      stderrPreview: null
    };
  }

  const exePath = resolve(input.stdio.executable);
  const reachedLevels: AntigravityVerificationLevel[] = ["CONFIGURED"];

  let exeExists = false;
  try {
    exeExists = existsSync(exePath) && lstatSync(exePath).isFile();
  } catch {
    exeExists = false;
  }

  if (!exeExists) {
    return {
      connectivityStatus: "BLOCKED",
      highestVerifiedLevel: "CONFIGURED",
      reachedLevels,
      transport: "stdio",
      command: exePath,
      argCount: input.stdio.args.length,
      protocolVersion: null,
      serverInfo: { name: null, version: null },
      serverCapabilities: null,
      discoveredTools: [],
      primaryToolAvailable: false,
      primaryToolSchemaValid: false,
      writeToolsAvailable: [],
      supportedOperations: [],
      limits: {
        maxReadBytes: effectivePolicy.maxReadBytes,
        maxTaskChars: effectivePolicy.maxTaskChars,
        maxLogicChangedLines: effectivePolicy.maxLogicChangedLines,
        maxLogicEditFiles: effectivePolicy.maxLogicEditFiles,
        maxWriteBytes: effectivePolicy.maxWriteBytes,
        serverEnforcesReadLimit: true,
        serverEnforcesLogicLineLimit: false,
        clientEnforcesLogicLineLimit: true,
        persistentWriteRequiresSeparateTool: true
      },
      fileScopeBehavior: "Not verified (executable missing).",
      retryBehavior: "Not verified.",
      tokenTelemetryAvailable: false,
      hardTokenCapEnforceable: false,
      sessionIsolationNote: "Not verified.",
      blockers: [`Configured Antigravity MCP bridge executable does not exist: "${exePath}".`],
      warnings: [],
      errorCode: "AGY_EXECUTABLE_NOT_FOUND",
      stderrPreview: null
    };
  }

  reachedLevels.push("PROCESS_AVAILABLE");

  const effectiveBridgeRoot = resolve(
    input.worktreePath ?? input.stdio.bridgeRoot ?? process.cwd()
  );
  const factory = input.clientFactory ?? new OfficialAntigravityMcpClientFactory();

  let session: AntigravityMcpSessionHandle;
  try {
    session = await factory.connectStdio({
      stdio: input.stdio,
      effectiveBridgeRoot,
      cwd: effectiveBridgeRoot,
      ...(input.authToken !== undefined ? { authToken: input.authToken } : {}),
      timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
    });
  } catch (error) {
    const classified = classifyAntigravityMcpError(error, {
      callerAborted: input.signal?.aborted === true,
      ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
    });
    return {
      connectivityStatus: classified.resultStatus === "FAILED" ? "FAIL" : "BLOCKED",
      highestVerifiedLevel: "PROCESS_AVAILABLE",
      reachedLevels,
      transport: "stdio",
      command: exePath,
      argCount: input.stdio.args.length,
      protocolVersion: null,
      serverInfo: { name: null, version: null },
      serverCapabilities: null,
      discoveredTools: [],
      primaryToolAvailable: false,
      primaryToolSchemaValid: false,
      writeToolsAvailable: [],
      supportedOperations: [],
      limits: {
        maxReadBytes: effectivePolicy.maxReadBytes,
        maxTaskChars: effectivePolicy.maxTaskChars,
        maxLogicChangedLines: effectivePolicy.maxLogicChangedLines,
        maxLogicEditFiles: effectivePolicy.maxLogicEditFiles,
        maxWriteBytes: effectivePolicy.maxWriteBytes,
        serverEnforcesReadLimit: true,
        serverEnforcesLogicLineLimit: false,
        clientEnforcesLogicLineLimit: true,
        persistentWriteRequiresSeparateTool: true
      },
      fileScopeBehavior: "Not verified (handshake failed).",
      retryBehavior: "Not verified.",
      tokenTelemetryAvailable: false,
      hardTokenCapEnforceable: false,
      sessionIsolationNote: "Not verified.",
      blockers: [classified.message],
      warnings: [],
      errorCode: classified.code,
      stderrPreview: null
    };
  }

  try {
    return await inspectConnectedAntigravitySession({
      session,
      command: exePath,
      argCount: input.stdio.args.length,
      policy: effectivePolicy,
      modelMaxRetries: input.stdio.modelMaxRetries ?? 0,
      timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {})
    });
  } finally {
    await session.close();
  }
}
