import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ChildProcessCommandRunner,
  createPostgresDatabaseFromConfig,
  loadFactoryConfig,
  redactSecretsFromText,
  resolveConfiguredSecret,
  SecretStoreRegistry,
  UnityBatchmodeCliHook,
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

export interface RunDoctorOptions {
  readonly configPath?: string;
  readonly unityProjectPath?: string;
  readonly unityExecutablePath?: string;
  readonly antigravityStdioCommand?: string;
  readonly skipDb?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function firstLine(text: string): string {
  return text.replace(/\r\n/g, "\n").split("\n")[0]?.trim() ?? "";
}

async function probeAntigravityMcpHttp(input: {
  readonly endpoint: string;
  readonly authToken?: string;
  readonly timeoutMs: number;
}): Promise<DoctorCheckResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream"
  };
  if (input.authToken !== undefined && input.authToken.length > 0) {
    headers["authorization"] = `Bearer ${input.authToken}`;
  }

  const initRequest = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "game-factory-doctor", version: "0.1.0" }
    }
  };

  try {
    const response = await fetch(input.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(initRequest),
      signal: AbortSignal.timeout(input.timeoutMs)
    });

    const rawBody = await response.text();
    if (!response.ok) {
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: true,
        exitCode: response.status,
        summary: `MCP HTTP/SSE endpoint returned HTTP ${response.status} during initialize handshake.`,
        evidence: {
          endpoint: input.endpoint,
          httpStatus: response.status,
          bodyPreview: redactSecretsFromText(rawBody.slice(0, 300))
        },
        remediation:
          "Start the Antigravity MCP bridge and verify providers.antigravity.bridgeEndpoint and authTokenSecretRef."
      };
    }

    // Parse direct JSON or first SSE `data:` frame.
    let jsonText = rawBody.trim();
    if (jsonText.includes("data:")) {
      const dataLine = jsonText
        .replace(/\r\n/g, "\n")
        .split("\n")
        .find((line) => line.startsWith("data:"));
      if (dataLine !== undefined) {
        jsonText = dataLine.slice("data:".length).trim();
      }
    }

    const parsed = JSON.parse(jsonText) as {
      jsonrpc?: unknown;
      result?: { serverInfo?: unknown; capabilities?: unknown; protocolVersion?: unknown };
      error?: { code?: unknown; message?: unknown };
    };

    if (parsed.jsonrpc !== "2.0" || parsed.result === undefined) {
      return {
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "FAIL",
        executed: true,
        exitCode: 1,
        summary: `Endpoint responded, but JSON-RPC 2.0 MCP initialize handshake failed (${parsed.error ? String(parsed.error.message) : "missing result"}).`,
        evidence: { endpoint: input.endpoint },
        remediation: "Verify the configured URL serves the MCP JSON-RPC 2.0 initialize method."
      };
    }

    // Attempt capability/tool list discovery as second step of handshake verification.
    let discoveredToolCount: number | null = null;
    try {
      const toolsResp = await fetch(input.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(input.timeoutMs)
      });
      if (toolsResp.ok) {
        const toolsBody = (await toolsResp.text()).trim();
        const toolsJson = toolsBody.includes("data:")
          ? (toolsBody
              .replace(/\r\n/g, "\n")
              .split("\n")
              .find((l) => l.startsWith("data:"))
              ?.slice(5)
              .trim() ?? toolsBody)
          : toolsBody;
        const toolsParsed = JSON.parse(toolsJson) as { result?: { tools?: unknown[] } };
        if (Array.isArray(toolsParsed.result?.tools)) {
          discoveredToolCount = toolsParsed.result.tools.length;
        }
      }
    } catch {
      discoveredToolCount = null;
    }

    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "PASS",
      executed: true,
      exitCode: 0,
      summary: `MCP JSON-RPC initialize handshake succeeded (protocol=${String(parsed.result.protocolVersion ?? "unknown")}, tools=${discoveredToolCount ?? "not_listed"}).`,
      evidence: {
        endpoint: input.endpoint,
        protocolVersion: parsed.result.protocolVersion ?? null,
        serverInfo: parsed.result.serverInfo ?? null,
        hasCapabilities: parsed.result.capabilities !== undefined,
        discoveredToolCount
      }
    };
  } catch (error) {
    const detail = redactSecretsFromText(
      error instanceof Error ? error.message : "connection failed"
    );
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: true,
      exitCode: null,
      summary: `Failed to connect to Antigravity MCP bridge at "${input.endpoint}": ${detail}`,
      evidence: { endpoint: input.endpoint },
      remediation:
        "Ensure the Antigravity MCP bridge is running and reachable at providers.antigravity.bridgeEndpoint."
    };
  }
}

async function probeAntigravityMcpStdio(input: {
  readonly commandLine: string;
  readonly timeoutMs: number;
}): Promise<DoctorCheckResult> {
  const parts = input.commandLine
    .trim()
    .split(/\s+/)
    .filter((s) => s.length > 0);
  const exe = parts[0];
  if (exe === undefined) {
    return {
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      summary: "Antigravity stdio MCP bridge command is empty.",
      remediation:
        "Configure --antigravity-cmd / FACTORY_ANTIGRAVITY_BRIDGE_CMD or switch bridgeTransport to http/sse with bridgeEndpoint."
    };
  }

  return new Promise<DoctorCheckResult>((resolvePromise) => {
    let settled = false;
    let buffer = "";
    const child = spawn(exe, parts.slice(1), {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const finish = (result: DoctorCheckResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Ignore cleanup errors.
      }
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      finish({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: true,
        exitCode: null,
        summary: `Timed out after ${input.timeoutMs}ms waiting for MCP stdio JSON-RPC initialize response.`,
        evidence: { command: exe },
        remediation: "Verify the configured stdio MCP server speaks JSON-RPC 2.0 over stdin/stdout."
      });
    }, input.timeoutMs);

    child.on("error", (err) => {
      finish({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        summary: `Failed to spawn Antigravity stdio MCP bridge "${exe}": ${err.message}`,
        remediation:
          "Install or configure the Antigravity MCP bridge executable in PATH / FACTORY_ANTIGRAVITY_BRIDGE_CMD."
      });
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.replace(/\r\n/g, "\n").split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) {
          continue;
        }
        try {
          const parsed = JSON.parse(trimmed) as {
            jsonrpc?: unknown;
            id?: unknown;
            result?: { protocolVersion?: unknown; serverInfo?: unknown; capabilities?: unknown };
            error?: { message?: unknown };
          };
          if (parsed.jsonrpc === "2.0" && parsed.id === 1) {
            if (parsed.result !== undefined) {
              finish({
                id: "antigravity_mcp",
                name: "Antigravity MCP Bridge Handshake",
                required: true,
                status: "PASS",
                executed: true,
                exitCode: 0,
                summary: `MCP stdio JSON-RPC initialize handshake succeeded (protocol=${String(parsed.result.protocolVersion ?? "unknown")}).`,
                evidence: {
                  transport: "stdio",
                  command: exe,
                  protocolVersion: parsed.result.protocolVersion ?? null,
                  serverInfo: parsed.result.serverInfo ?? null,
                  hasCapabilities: parsed.result.capabilities !== undefined
                }
              });
            } else {
              finish({
                id: "antigravity_mcp",
                name: "Antigravity MCP Bridge Handshake",
                required: true,
                status: "FAIL",
                executed: true,
                exitCode: 1,
                summary: `MCP stdio initialize returned JSON-RPC error: ${String(parsed.error?.message ?? "unknown")}`,
                remediation: "Check Antigravity MCP server logs and protocol version compatibility."
              });
            }
          }
        } catch {
          // Ignore non-JSON startup banner lines.
        }
      }
    });

    child.on("exit", (code) => {
      if (!settled) {
        finish({
          id: "antigravity_mcp",
          name: "Antigravity MCP Bridge Handshake",
          required: true,
          status: "BLOCKED",
          executed: true,
          exitCode: code,
          summary: `Antigravity stdio MCP bridge exited (code=${String(code)}) before completing initialize handshake.`,
          remediation: "Inspect Antigravity MCP bridge configuration and startup arguments."
        });
      }
    });

    const initMsg = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "game-factory-doctor", version: "0.1.0" }
      }
    })}\n`;
    child.stdin.write(initMsg);
  });
}

/**
 * Executes real target-machine environment checks for `factory doctor` (FCT-P0-11):
 * - Git & .NET CLI real executable probes
 * - PostgreSQL real connection & migration table check
 * - REAL `Unity.exe -batchmode -quit -projectPath <valid-path> -logFile <temp-log>` execution
 * - REAL Antigravity MCP bridge JSON-RPC initialize handshake + capability discovery
 * - Android toolchain (`ANDROID_HOME`/`ANDROID_SDK_ROOT`, `adb`, `java`)
 *
 * Missing dependencies ALWAYS produce truthful `BLOCKED` or `NOT_VERIFIED`, NEVER fabricated PASS.
 */
export async function runFactoryDoctor(options: RunDoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const runner = new ChildProcessCommandRunner();
  const checks: DoctorCheckResult[] = [];

  // 0. Load configuration (global stage only so doctor still inspects every dependency even when partial).
  let loaded: LoadedFactoryConfig | undefined;
  let config: FactoryConfig | undefined;
  try {
    loaded = loadFactoryConfig({
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      env,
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

  // 3. PostgreSQL real connectivity check
  if (options.skipDb === true) {
    checks.push({
      id: "postgres",
      name: "PostgreSQL Control Plane DB",
      required: true,
      status: "NOT_VERIFIED",
      executed: false,
      exitCode: null,
      summary: "Database check skipped via --skip-db.",
      remediation: "Re-run `factory doctor` without --skip-db once FACTORY_DATABASE_URL is configured."
    });
  } else if (config === undefined) {
    checks.push({
      id: "postgres",
      name: "PostgreSQL Control Plane DB",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      summary: "Cannot test PostgreSQL because Factory configuration failed to load.",
      remediation: "Fix configuration and set FACTORY_DATABASE_URL."
    });
  } else {
    let db;
    try {
      const secretStores = new SecretStoreRegistry();
      db = createPostgresDatabaseFromConfig(config, { secretStores, connectionTimeoutMs: 5_000 });
      const ver = await db.query<{ version: string }>("SELECT version() AS version");
      let appliedMigrations: number | null = null;
      try {
        const mig = await db.query<{ cnt: string }>("SELECT COUNT(*) AS cnt FROM schema_migrations");
        appliedMigrations = Number(mig.rows[0]?.cnt ?? 0);
      } catch {
        appliedMigrations = null;
      }
      checks.push({
        id: "postgres",
        name: "PostgreSQL Control Plane DB",
        required: true,
        status: "PASS",
        executed: true,
        exitCode: 0,
        summary: `Connected to PostgreSQL (${firstLine(ver.rows[0]?.version ?? "ok")}; applied migrations=${appliedMigrations ?? "uninitialized"}).`,
        evidence: { appliedMigrations }
      });
    } catch (error) {
      const detail = redactSecretsFromText(error instanceof Error ? error.message : "DB error");
      checks.push({
        id: "postgres",
        name: "PostgreSQL Control Plane DB",
        required: true,
        status: "BLOCKED",
        executed: true,
        exitCode: 1,
        summary: `PostgreSQL unavailable: ${detail}`,
        remediation:
          "Start PostgreSQL (e.g. docker compose -f docker-compose.dev.yml up -d), set FACTORY_DATABASE_URL, and run `factory db migrate`."
      });
    } finally {
      if (db !== undefined) {
        await db.close();
      }
    }
  }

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

  // 5. REAL Antigravity MCP bridge handshake & capability discovery (never process-existence-only!)
  const transport = config?.providers.antigravity.bridgeTransport ?? "stdio";
  const bridgeEndpoint =
    config?.providers.antigravity.bridgeEndpoint ?? env["FACTORY_ANTIGRAVITY_BRIDGE_ENDPOINT"];
  const stdioCmd =
    options.antigravityStdioCommand ?? env["FACTORY_ANTIGRAVITY_BRIDGE_CMD"];

  if (transport === "http" || transport === "sse") {
    if (bridgeEndpoint === undefined || bridgeEndpoint.trim().length === 0) {
      checks.push({
        id: "antigravity_mcp",
        name: "Antigravity MCP Bridge Handshake",
        required: true,
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        summary: `Antigravity MCP transport is "${transport}" but bridgeEndpoint is not configured.`,
        remediation:
          "Set providers.antigravity.bridgeEndpoint (or FACTORY_ANTIGRAVITY_BRIDGE_ENDPOINT) and re-run `factory doctor`."
      });
    } else {
      let authToken: string | undefined;
      if (config?.providers.antigravity.authTokenSecretRef !== undefined) {
        try {
          const resolved = resolveConfiguredSecret(
            config.providers.antigravity.authTokenSecretRef,
            "providers.antigravity.authTokenSecretRef",
            "worker_antigravity",
            new SecretStoreRegistry()
          );
          authToken = resolved.expose();
        } catch {
          authToken = undefined;
        }
      }
      checks.push(
        await probeAntigravityMcpHttp({
          endpoint: bridgeEndpoint.trim(),
          ...(authToken !== undefined ? { authToken } : {}),
          timeoutMs: 10_000
        })
      );
    }
  } else if (stdioCmd !== undefined && stdioCmd.trim().length > 0) {
    checks.push(await probeAntigravityMcpStdio({ commandLine: stdioCmd, timeoutMs: 10_000 }));
  } else {
    checks.push({
      id: "antigravity_mcp",
      name: "Antigravity MCP Bridge Handshake",
      required: true,
      status: "BLOCKED",
      executed: false,
      exitCode: null,
      summary:
        "Antigravity MCP bridge is not configured (no stdio bridge command or HTTP/SSE bridgeEndpoint); real MCP handshake cannot run.",
      remediation:
        "Configure providers.antigravity.bridgeTransport=http|sse with bridgeEndpoint, or pass --antigravity-cmd / FACTORY_ANTIGRAVITY_BRIDGE_CMD for stdio handshake verification."
    });
  }

  // 6. Android toolchain readiness (Android-first target per backlog working defaults)
  const androidSdk = env["ANDROID_HOME"] ?? env["ANDROID_SDK_ROOT"];
  const javaHome = env["JAVA_HOME"];
  const adbExe =
    androidSdk && existsSync(resolve(androidSdk, "platform-tools", "adb.exe"))
      ? resolve(androidSdk, "platform-tools", "adb.exe")
      : "adb";
  const adbProbe = await runner.run(adbExe, ["version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  const javaProbe = await runner.run("java", ["-version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  const androidReady =
    Boolean(androidSdk && existsSync(androidSdk)) &&
    adbProbe.executed &&
    adbProbe.exitCode === 0 &&
    javaProbe.executed &&
    javaProbe.exitCode === 0;

  checks.push({
    id: "android_toolchain",
    name: "Android Build Toolchain (SDK / ADB / JDK)",
    required: false,
    status: androidReady ? "PASS" : "BLOCKED",
    executed: adbProbe.executed || javaProbe.executed,
    exitCode: androidReady ? 0 : (adbProbe.exitCode ?? javaProbe.exitCode ?? null),
    summary: androidReady
      ? `Android SDK (${androidSdk}), adb, and JDK verified.`
      : `Android toolchain incomplete (ANDROID_HOME/SDK=${androidSdk ?? "unset"}, JAVA_HOME=${javaHome ?? "unset"}, adbExit=${String(adbProbe.exitCode)}, javaExit=${String(javaProbe.exitCode)}).`,
    evidence: {
      androidSdkRoot: androidSdk ?? null,
      javaHome: javaHome ?? null,
      adbExitCode: adbProbe.exitCode,
      javaExitCode: javaProbe.exitCode
    },
    ...(!androidReady
      ? {
          remediation:
            "Install Unity Android Build Support (SDK/NDK/OpenJDK) or configure ANDROID_HOME, JAVA_HOME, and adb on PATH before Android APK/AAB builds (P2-01)."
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
