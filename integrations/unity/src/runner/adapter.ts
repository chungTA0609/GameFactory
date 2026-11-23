import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  UNITY_BUILDER_EXECUTE_METHODS,
  type BuildAndroidJobInput,
  type BuildPrefabsJobInput,
  type BuildSceneJobInput,
  type ExportIosJobInput,
  type FactoryBuilderJobDescriptor,
  type FactoryBuilderResultPayload,
  type ImportAssetsJobInput,
  type ProcessTerminationKind,
  type UnityAssetImportOutcome,
  type UnityAssetImportPort,
  type UnityAssetImportRequest,
  type UnityBuildTarget,
  type UnityBuilderOperation,
  type UnityPrefabBuildOutcome,
  type UnityPrefabBuildPort,
  type UnityPrefabBuildRequest,
  type UnityProjectMetadata,
  type VerifyEnvironmentJobInput
} from "@game-factory/contracts";
import {
  DEFAULT_UNITY_ERROR_SLICE_MAX_BYTES,
  extractBoundedUnityDiagnostics,
  redactUnitySecretsFromText
} from "./diagnostics.js";
import {
  compareUnityEditorVersions,
  inspectRelativePathInCanonicalRoot,
  inspectUnityEnvironment,
  parseUnityEditorVersionFromPath,
  resolveAndValidateUnityProject
} from "./environment.js";
import { UnityRunnerError, type UnityRunnerErrorCode } from "./errors.js";
import {
  buildAndroidJobDescriptor,
  buildExportIosJobDescriptor,
  buildImportAssetsJobDescriptor,
  buildPrefabsJobDescriptor,
  buildSceneJobDescriptor,
  buildVerifyEnvironmentJobDescriptor,
  parseAndVerifyFactoryBuilderResult,
  toRepoRelativeUnityPath
} from "./job-descriptor.js";
import {
  DefaultUnityProcessRunner,
  DefaultWindowsUnityProcessDetector
} from "./process-runner.js";
import type {
  UnityActiveProcessDetector,
  UnityApprovedSpecAuthorizer,
  UnityCliAdapterConfig,
  UnityCliAdapterDependencies,
  UnityCommandProcessRunner,
  UnityDiagnosticSliceResult,
  UnityEnvironmentReport,
  UnityExecutionAuthorization,
  UnityLeaseAuthorizer,
  UnityOperationExecutionResult,
  UnityProvenanceReceiptRecorder,
  UnityStaticCheckCompileContext,
  UnityStaticCheckCompileHook,
  UnityStaticCheckStageResult
} from "./types.js";

const DEFAULT_UNITY_BATCHMODE_TIMEOUT_MS = 10 * 60 * 1000;

function normalizeFsKey(absPath: string): string {
  const resolved = resolve(absPath);
  let canonical = resolved;
  if (existsSync(resolved)) {
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      canonical = resolved;
    }
  }
  const normalized = canonical.replaceAll("/", "\\").replace(/\\+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function abortReasonMessage(signal: AbortSignal | undefined, knownSecrets: readonly string[]): string {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return redactUnitySecretsFromText(reason.message, knownSecrets);
  }
  if (typeof reason === "string" && reason.trim().length > 0) {
    return redactUnitySecretsFromText(reason.trim(), knownSecrets);
  }
  return "Execution aborted via AbortSignal (lease fencing/heartbeat lost).";
}

function isUnityProvenanceRelevantPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".unity") || lower.endsWith(".prefab") || lower.endsWith(".meta");
}

function isMutatingOperation(operation: UnityBuilderOperation): boolean {
  return operation !== "verify_environment";
}

/**
 * Deterministic 0-LLM Unity-first CLI Adapter (FCT-P1-03).
 *
 * Responsibilities:
 * - Locates and validates configured Unity Editor & Unity project (root or subdirectory)
 * - Enforces single-Unity-process ownership, worktree containment, lease fencing, and approved spec gates
 * - Invokes Unity Editor via native CLI (`shell: false`, explicit argument array)
 * - Drives allowlisted `FactoryBuilder.cs` entry points with versioned per-invocation JSON descriptors
 * - Verifies machine-readable completion markers by exact `invocationId` and `operation`
 * - Captures bounded, secret-redacted diagnostics without ever returning full raw Editor.log
 * - Records trusted Unity provenance receipts ONLY after verified Editor exit 0 + verified outputs
 * - Integrates cleanly with `StaticCheckRunner` via `createStaticCheckCompileHook()`
 */
export class UnityCliAdapter {
  readonly #config: UnityCliAdapterConfig;
  readonly #processRunner: UnityCommandProcessRunner;
  readonly #processDetector: UnityActiveProcessDetector;
  readonly #leaseAuthorizer: UnityLeaseAuthorizer | undefined;
  readonly #specAuthorizer: UnityApprovedSpecAuthorizer | undefined;
  readonly #provenanceRecorder: UnityProvenanceReceiptRecorder | undefined;

  public constructor(
    config: UnityCliAdapterConfig = {},
    deps: UnityCliAdapterDependencies = {}
  ) {
    if (
      config.batchmodeTimeoutMs !== undefined &&
      (!Number.isInteger(config.batchmodeTimeoutMs) || config.batchmodeTimeoutMs <= 0)
    ) {
      throw new UnityRunnerError(
        "UNITY_CONFIG_INVALID",
        "BLOCKED",
        `batchmodeTimeoutMs must be a positive integer (received ${String(config.batchmodeTimeoutMs)}).`
      );
    }
    if (
      config.errorSliceMaxBytes !== undefined &&
      (!Number.isInteger(config.errorSliceMaxBytes) || config.errorSliceMaxBytes <= 0)
    ) {
      throw new UnityRunnerError(
        "UNITY_CONFIG_INVALID",
        "BLOCKED",
        `errorSliceMaxBytes must be a positive integer (received ${String(config.errorSliceMaxBytes)}).`
      );
    }

    this.#config = config;
    this.#processRunner = deps.processRunner ?? new DefaultUnityProcessRunner();
    this.#processDetector = deps.processDetector ?? new DefaultWindowsUnityProcessDetector();
    this.#leaseAuthorizer = deps.leaseAuthorizer;
    this.#specAuthorizer = deps.specAuthorizer;
    this.#provenanceRecorder = deps.provenanceRecorder;
  }

  public inspectEnvironment(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly requestedBuildTargets?: readonly UnityBuildTarget[];
    readonly allowStandardDiscovery?: boolean;
  }): UnityEnvironmentReport {
    return inspectUnityEnvironment({
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath ?? this.#config.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion ?? this.#config.expectedEditorVersion,
      requestedBuildTargets:
        input.requestedBuildTargets ??
        (this.#config.targetPlatform !== undefined ? [this.#config.targetPlatform] : ["android"]),
      ...(this.#config.env !== undefined ? { env: this.#config.env } : {}),
      allowStandardDiscovery: input.allowStandardDiscovery === true
    });
  }

  public async verifyEnvironment(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly payload?: VerifyEnvironmentJobInput;
    readonly timeoutMs?: number;
  }): Promise<UnityOperationExecutionResult> {
    return this.#executeBuilderOperation({
      operation: "verify_environment",
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      authorization: input.authorization,
      timeoutMs: input.timeoutMs,
      buildDescriptor: ({ invocationId, expectedVersion }) =>
        buildVerifyEnvironmentJobDescriptor({
          invocationId,
          expectedProjectVersion: expectedVersion,
          ...(input.payload !== undefined ? { payload: input.payload } : {})
        })
    });
  }

  public async importAssets(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly payload: ImportAssetsJobInput;
    readonly timeoutMs?: number;
  }): Promise<UnityOperationExecutionResult> {
    return this.#executeBuilderOperation({
      operation: "import_assets",
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      authorization: input.authorization,
      timeoutMs: input.timeoutMs,
      buildDescriptor: ({ invocationId, expectedVersion, projectMetadata, taskScope }) =>
        buildImportAssetsJobDescriptor({
          invocationId,
          expectedProjectVersion: expectedVersion,
          canonicalProjectRoot: projectMetadata.canonicalProjectRoot,
          projectRelativePath: projectMetadata.projectRelativePath,
          ...(taskScope !== undefined ? { taskScope } : {}),
          payload: input.payload
        })
    });
  }

  public async buildScene(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly payload: BuildSceneJobInput;
    readonly timeoutMs?: number;
  }): Promise<UnityOperationExecutionResult> {
    return this.#executeBuilderOperation({
      operation: "build_scene",
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      authorization: input.authorization,
      timeoutMs: input.timeoutMs,
      buildDescriptor: ({ invocationId, expectedVersion, projectMetadata, taskScope }) =>
        buildSceneJobDescriptor({
          invocationId,
          expectedProjectVersion: expectedVersion,
          canonicalProjectRoot: projectMetadata.canonicalProjectRoot,
          projectRelativePath: projectMetadata.projectRelativePath,
          ...(taskScope !== undefined ? { taskScope } : {}),
          payload: input.payload
        })
    });
  }

  public async buildPrefabs(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly payload: BuildPrefabsJobInput;
    readonly timeoutMs?: number;
  }): Promise<UnityOperationExecutionResult> {
    return this.#executeBuilderOperation({
      operation: "build_prefabs",
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      authorization: input.authorization,
      timeoutMs: input.timeoutMs,
      buildDescriptor: ({ invocationId, expectedVersion, projectMetadata, taskScope }) =>
        buildPrefabsJobDescriptor({
          invocationId,
          expectedProjectVersion: expectedVersion,
          canonicalProjectRoot: projectMetadata.canonicalProjectRoot,
          projectRelativePath: projectMetadata.projectRelativePath,
          ...(taskScope !== undefined ? { taskScope } : {}),
          payload: input.payload
        })
    });
  }

  public async buildAndroid(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly payload: BuildAndroidJobInput;
    readonly timeoutMs?: number;
  }): Promise<UnityOperationExecutionResult> {
    return this.#executeBuilderOperation({
      operation: "build_android",
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      authorization: input.authorization,
      timeoutMs: input.timeoutMs,
      buildDescriptor: ({ invocationId, expectedVersion, projectMetadata, taskScope }) =>
        buildAndroidJobDescriptor({
          invocationId,
          expectedProjectVersion: expectedVersion,
          canonicalProjectRoot: projectMetadata.canonicalProjectRoot,
          projectRelativePath: projectMetadata.projectRelativePath,
          ...(taskScope !== undefined ? { taskScope } : {}),
          payload: input.payload
        })
    });
  }

  public async exportIos(input: {
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly payload: ExportIosJobInput;
    readonly timeoutMs?: number;
  }): Promise<UnityOperationExecutionResult> {
    return this.#executeBuilderOperation({
      operation: "export_ios",
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      authorization: input.authorization,
      timeoutMs: input.timeoutMs,
      buildDescriptor: ({ invocationId, expectedVersion, projectMetadata, taskScope }) =>
        buildExportIosJobDescriptor({
          invocationId,
          expectedProjectVersion: expectedVersion,
          canonicalProjectRoot: projectMetadata.canonicalProjectRoot,
          projectRelativePath: projectMetadata.projectRelativePath,
          ...(taskScope !== undefined ? { taskScope } : {}),
          payload: input.payload
        })
    });
  }

  /**
   * Authoritative Unity Editor batchmode compile/import execution (`-batchmode -quit`)
   * with canonical worktree validation, Editor version verification, single-Unity-process
   * ownership guard, timeout/AbortSignal handling, and bounded redacted diagnostics.
   */
  public async runBatchmodeCompile(
    context: UnityStaticCheckCompileContext
  ): Promise<UnityStaticCheckStageResult> {
    const knownSecrets = this.#config.knownSecrets ?? [];
    if (context.abortSignal?.aborted === true) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        terminationKind: "aborted",
        reason: `Unity batchmode compilation aborted before launch: ${abortReasonMessage(context.abortSignal, knownSecrets)}`,
        nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
        diagnostics: null
      };
    }

    const envReport = this.inspectEnvironment({
      worktreePath: context.worktreePath,
      unityProjectPath: context.unityProjectPath,
      unityExecutablePath: context.unityExecutablePath ?? this.#config.unityExecutablePath
    });

    if (!envReport.executableAvailable || envReport.executablePath === null) {
      const code = envReport.errorCode ?? "UNITY_EXECUTABLE_NOT_CONFIGURED";
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason:
          envReport.blockers[0] ??
          "Unity executable is not configured or unavailable; authoritative Unity batchmode compilation cannot run.",
        nonExecutionReason: code,
        diagnostics: null
      };
    }

    if (!envReport.projectValid || envReport.projectMetadata === null) {
      const code = envReport.errorCode ?? "UNITY_PROJECT_INVALID";
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: redactUnitySecretsFromText(
          envReport.blockers[0] ?? "Unity project validation failed.",
          knownSecrets
        ),
        nonExecutionReason: code,
        diagnostics: null
      };
    }

    if (envReport.versionVerification === "mismatch") {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: redactUnitySecretsFromText(envReport.versionDetail, knownSecrets),
        nonExecutionReason: "UNITY_VERSION_MISMATCH",
        diagnostics: null
      };
    }

    const processCheck = await this.#ensureNoActiveUnityProcess(envReport.projectMetadata);
    if (!processCheck.ok) {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: 0,
        reason: redactUnitySecretsFromText(processCheck.reason, knownSecrets),
        nonExecutionReason: processCheck.code,
        diagnostics: null
      };
    }

    const logDir = resolve(context.logDirectory ?? this.#config.logDirectory ?? tmpdir());
    mkdirSync(logDir, { recursive: true });
    const tempLogPath = resolve(logDir, `factory-unity-compile-${randomUUID()}.log`);

    const args: string[] = ["-batchmode", "-quit"];
    if (this.#config.noGraphics === true) {
      args.push("-nographics");
    }
    args.push("-projectPath", envReport.projectMetadata.canonicalProjectRoot, "-logFile", tempLogPath);

    const proc = await this.#processRunner.run(envReport.executablePath, args, {
      cwd: envReport.projectMetadata.canonicalProjectRoot,
      timeoutMs: context.timeoutMs,
      envProfile: "unity_execution",
      ...(this.#config.env !== undefined ? { sourceEnv: this.#config.env } : {}),
      ...(context.abortSignal !== undefined ? { abortSignal: context.abortSignal } : {})
    });

    let logText = "";
    if (existsSync(tempLogPath)) {
      try {
        logText = readFileSync(tempLogPath, "utf8");
      } catch {
        logText = "";
      }
      try {
        rmSync(tempLogPath, { force: true });
      } catch {
        // Ignore cleanup failure on locked temporary log file.
      }
    }

    const combinedOutput = [proc.stderr, proc.stdout, logText]
      .filter((s) => s.length > 0)
      .join("\n");
    const hasOutput = combinedOutput.trim().length > 0;
    const sliceDiagnostics = (): UnityDiagnosticSliceResult | null =>
      hasOutput
        ? extractBoundedUnityDiagnostics({
            rawOutput: combinedOutput,
            maxBytes: context.errorSliceMaxBytes,
            taskScopePrefixes: context.taskScope,
            knownSecrets
          })
        : null;

    if (proc.aborted === true || proc.terminationKind === "aborted") {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: proc.executed,
        exitCode: null,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "aborted",
        reason: `Unity batchmode compilation aborted to prevent unsafe concurrent writes: ${redactUnitySecretsFromText(proc.spawnError ?? abortReasonMessage(context.abortSignal, knownSecrets), knownSecrets)}`,
        nonExecutionReason: "EXECUTION_ABORTED_LEASE_LOST",
        diagnostics: sliceDiagnostics()
      };
    }

    if (proc.timedOut === true || proc.terminationKind === "timed_out") {
      const signalSuffix = proc.signal ? `, signal=${proc.signal}` : "";
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: true,
        exitCode: proc.exitCode,
        durationMs: proc.durationMs,
        timedOut: true,
        terminationKind: "timed_out",
        reason: `Unity Editor -batchmode -quit timed out after ${proc.durationMs}ms (limit ${context.timeoutMs}ms${signalSuffix}); refusing PASS.`,
        nonExecutionReason: "UNITY_BATCHMODE_TIMED_OUT",
        diagnostics: sliceDiagnostics()
      };
    }

    if (!proc.executed || proc.terminationKind === "spawn_failed") {
      return {
        stage: "unity_batchmode_compile",
        outcome: "BLOCKED",
        executed: false,
        exitCode: null,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "spawn_failed",
        reason: `Failed to execute Unity batchmode process: ${redactUnitySecretsFromText(proc.spawnError ?? "unknown error", knownSecrets)}.`,
        nonExecutionReason: "UNITY_SPAWN_FAILED",
        diagnostics: null
      };
    }

    if (proc.exitCode === 0 && proc.terminationKind !== "signal_terminated") {
      return {
        stage: "unity_batchmode_compile",
        outcome: "PASS",
        executed: true,
        exitCode: 0,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "succeeded",
        reason: "Unity Editor -batchmode -quit import/compile exited with code 0.",
        diagnostics: null
      };
    }

    const terminationKind: ProcessTerminationKind =
      proc.terminationKind === "signal_terminated" ? "signal_terminated" : "non_zero_exit";
    const diagnostics = extractBoundedUnityDiagnostics({
      rawOutput: hasOutput
        ? combinedOutput
        : redactUnitySecretsFromText(
            proc.spawnError ?? "Unity batchmode terminated without output.",
            knownSecrets
          ),
      maxBytes: context.errorSliceMaxBytes,
      taskScopePrefixes: context.taskScope,
      knownSecrets
    });

    return {
      stage: "unity_batchmode_compile",
      outcome: "FAIL",
      executed: true,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      timedOut: false,
      terminationKind,
      reason:
        terminationKind === "signal_terminated"
          ? `Unity Editor -batchmode -quit terminated abnormally (${proc.signal ? `signal ${proc.signal}` : redactUnitySecretsFromText(proc.spawnError ?? "terminated", knownSecrets)}).`
          : `Unity Editor -batchmode -quit exited with code ${String(proc.exitCode)}.`,
      diagnostics
    };
  }

  /**
   * Returns a `StaticCheckRunner`-compatible `UnityBatchmodeCompileHook` backed by this
   * adapter, reusing FCT-P0-12's Guardrails -> Roslyn -> Unity orchestration without duplication.
   */
  public createStaticCheckCompileHook(): UnityStaticCheckCompileHook {
    return {
      runUnityCompile: (context) => this.runBatchmodeCompile(context)
    };
  }

  /**
   * Returns a narrow `UnityAssetImportPort` for future FCT-P1-04 integration.
   * Imports pre-existing raw assets via Unity Editor APIs only; never downloads or generates assets.
   */
  public createAssetImportPort(): UnityAssetImportPort {
    return {
      importExistingAssets: async (
        request: UnityAssetImportRequest
      ): Promise<UnityAssetImportOutcome> => {
        const result = await this.importAssets({
          worktreePath: request.worktreePath,
          unityProjectPath: request.unityProjectPath,
          authorization: {
            mode: "authorized_task",
            projectId: request.projectId,
            featureRecordId: request.featureRecordId,
            specRevisionId: request.specRevisionId,
            specRevision: request.specRevision,
            expectedSnapshotHash: request.expectedSnapshotHash,
            taskId: request.taskId,
            taskKey: request.taskKey,
            attemptId: request.attemptId,
            slotId: request.slotId,
            worktreePath: request.worktreePath,
            leaseId: request.leaseId,
            holderId: request.holderId,
            fencingToken: request.fencingToken,
            actor: request.actor,
            ...(request.taskScope !== undefined ? { taskScope: request.taskScope } : {}),
            ...(request.abortSignal !== undefined ? { abortSignal: request.abortSignal } : {})
          },
          payload: {
            assetPaths: request.assetPaths,
            ...(request.importSettings !== undefined
              ? { importSettings: request.importSettings }
              : {}),
            ...(request.forceUpdate !== undefined ? { forceUpdate: request.forceUpdate } : {}),
            ...(request.saveAssets !== undefined ? { saveAssets: request.saveAssets } : {})
          }
        });

        return {
          status: result.status,
          executed: result.executed,
          exitCode: result.exitCode,
          terminationKind: result.terminationKind,
          summary: result.summary,
          importedAssets: result.builderResult?.outputs ?? [],
          errorCode: result.errorCode,
          errorSlice: result.diagnostics?.formattedPayload ?? null,
          provenanceReceipt: result.provenanceReceipt
        };
      }
    };
  }

  /**
   * Returns a narrow `UnityPrefabBuildPort` backed by `FactoryBuilder.BuildPrefabs`
   * so authorized asset pipeline workflows delegate prefab creation exclusively to Unity Editor.
   */
  public createPrefabBuildPort(): UnityPrefabBuildPort {
    return {
      buildPrefabs: async (
        request: UnityPrefabBuildRequest
      ): Promise<UnityPrefabBuildOutcome> => {
        const result = await this.buildPrefabs({
          worktreePath: request.worktreePath,
          unityProjectPath: request.unityProjectPath,
          authorization: {
            mode: "authorized_task",
            projectId: request.projectId,
            featureRecordId: request.featureRecordId,
            specRevisionId: request.specRevisionId,
            specRevision: request.specRevision,
            expectedSnapshotHash: request.expectedSnapshotHash,
            taskId: request.taskId,
            taskKey: request.taskKey,
            attemptId: request.attemptId,
            slotId: request.slotId,
            worktreePath: request.worktreePath,
            leaseId: request.leaseId,
            holderId: request.holderId,
            fencingToken: request.fencingToken,
            actor: request.actor,
            ...(request.taskScope !== undefined ? { taskScope: request.taskScope } : {}),
            ...(request.abortSignal !== undefined ? { abortSignal: request.abortSignal } : {})
          },
          payload: {
            prefabs: request.prefabs
          }
        });

        return {
          status: result.status,
          executed: result.executed,
          exitCode: result.exitCode,
          terminationKind: result.terminationKind,
          summary: result.summary,
          builtPrefabs: result.builderResult?.outputs ?? [],
          errorCode: result.errorCode,
          errorSlice: result.diagnostics?.formattedPayload ?? null,
          provenanceReceipt: result.provenanceReceipt
        };
      }
    };
  }

  async #ensureNoActiveUnityProcess(project: UnityProjectMetadata): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly code: UnityRunnerErrorCode; readonly reason: string }
  > {
    const targets =
      normalizeFsKey(project.canonicalProjectRoot) === normalizeFsKey(project.canonicalWorktreeRoot)
        ? [project.canonicalProjectRoot]
        : [project.canonicalWorktreeRoot, project.canonicalProjectRoot];

    for (const target of targets) {
      const probe = await this.#processDetector.findActiveUnityProcesses(target);
      if (!probe.probeReliable) {
        return {
          ok: false,
          code: "UNITY_PROCESS_PROBE_UNRELIABLE",
          reason:
            probe.reason ??
            `Unable to verify active Unity processes for "${target}"; refusing to launch Unity concurrently.`
        };
      }
      if (probe.activeProcesses.length > 0) {
        const list = probe.activeProcesses.map((p) => `${p.name}(pid=${p.pid})`).join(", ");
        return {
          ok: false,
          code: "UNITY_CONCURRENT_PROCESS_ACTIVE",
          reason: `Active Unity process(es) already target "${target}": ${list}. Never launch concurrent Unity processes against the same project/worktree.`
        };
      }
    }

    return { ok: true };
  }

  async #executeBuilderOperation(input: {
    readonly operation: UnityBuilderOperation;
    readonly worktreePath: string;
    readonly unityProjectPath?: string | undefined;
    readonly unityExecutablePath?: string | undefined;
    readonly expectedEditorVersion?: string | undefined;
    readonly authorization: UnityExecutionAuthorization;
    readonly timeoutMs?: number | undefined;
    readonly buildDescriptor: (ctx: {
      readonly invocationId: string;
      readonly expectedVersion: string;
      readonly projectMetadata: UnityProjectMetadata;
      readonly taskScope: readonly string[] | undefined;
    }) => FactoryBuilderJobDescriptor;
  }): Promise<UnityOperationExecutionResult> {
    const executeMethod = UNITY_BUILDER_EXECUTE_METHODS[input.operation];
    const invocationId = randomUUID();
    const knownSecrets = this.#config.knownSecrets ?? [];
    const errorSliceMaxBytes =
      this.#config.errorSliceMaxBytes ?? DEFAULT_UNITY_ERROR_SLICE_MAX_BYTES;
    const timeoutMs =
      input.timeoutMs ?? this.#config.batchmodeTimeoutMs ?? DEFAULT_UNITY_BATCHMODE_TIMEOUT_MS;
    const abortSignal = input.authorization.abortSignal;
    const taskScope =
      input.authorization.mode === "authorized_task" ? input.authorization.taskScope : undefined;

    const makeBlockedOrFailed = (params: {
      readonly status: "BLOCKED" | "FAIL" | "NOT_VERIFIED";
      readonly errorCode: UnityRunnerErrorCode;
      readonly summary: string;
      readonly executed?: boolean;
      readonly exitCode?: number | null;
      readonly durationMs?: number;
      readonly timedOut?: boolean;
      readonly terminationKind?: ProcessTerminationKind | null;
      readonly projectMetadata?: UnityProjectMetadata | null;
      readonly jobDescriptor?: FactoryBuilderJobDescriptor | null;
      readonly builderResult?: FactoryBuilderResultPayload | null;
      readonly diagnostics?: UnityDiagnosticSliceResult | null;
      readonly preservedTempDir?: string | null;
    }): UnityOperationExecutionResult => ({
      operation: input.operation,
      executeMethod,
      invocationId,
      status: params.status,
      executed: params.executed ?? false,
      exitCode: params.exitCode ?? null,
      durationMs: params.durationMs ?? 0,
      timedOut: params.timedOut ?? false,
      terminationKind: params.terminationKind ?? null,
      errorCode: params.errorCode,
      summary: redactUnitySecretsFromText(params.summary, knownSecrets),
      projectMetadata: params.projectMetadata ?? null,
      jobDescriptor: params.jobDescriptor ?? null,
      builderResult: params.builderResult ?? null,
      diagnostics: params.diagnostics ?? null,
      provenanceReceipt: null,
      preservedTempDir: params.preservedTempDir ?? null
    });

    // 1. Pre-launch abort check.
    if (abortSignal?.aborted === true) {
      return makeBlockedOrFailed({
        status: "BLOCKED",
        errorCode: "UNITY_EXECUTION_ABORTED",
        terminationKind: "aborted",
        summary: `Unity ${executeMethod} aborted before launch: ${abortReasonMessage(abortSignal, knownSecrets)}`
      });
    }

    // 2. Authorization boundary check: mutating operations MUST carry authorized_task + verified lease & approved spec.
    if (isMutatingOperation(input.operation)) {
      if (input.authorization.mode !== "authorized_task") {
        return makeBlockedOrFailed({
          status: "BLOCKED",
          errorCode: "UNITY_AUTHORIZATION_REQUIRED",
          summary: `Mutating Unity operation "${input.operation}" requires authorization.mode="authorized_task" with verified worktree lease and approved spec revision.`
        });
      }
      if (this.#leaseAuthorizer === undefined) {
        return makeBlockedOrFailed({
          status: "BLOCKED",
          errorCode: "UNITY_LEASE_INVALID",
          summary: `Cannot run mutating Unity operation "${input.operation}" without a configured UnityLeaseAuthorizer.`
        });
      }
      if (this.#specAuthorizer === undefined) {
        return makeBlockedOrFailed({
          status: "BLOCKED",
          errorCode: "UNITY_SPEC_NOT_APPROVED",
          summary: `Cannot run mutating Unity operation "${input.operation}" without a configured UnityApprovedSpecAuthorizer.`
        });
      }
    }

    // 3. Validate canonical Unity project & configured Unity executable.
    const projectResult = resolveAndValidateUnityProject({
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath
    });
    if (!projectResult.ok) {
      return makeBlockedOrFailed({
        status: "BLOCKED",
        errorCode: projectResult.code,
        summary: projectResult.reason
      });
    }
    const projectMetadata = projectResult.metadata;

    // Ensure authorized task worktreePath matches resolved canonical worktree root.
    if (input.authorization.mode === "authorized_task") {
      if (normalizeFsKey(input.authorization.worktreePath) !== normalizeFsKey(projectMetadata.canonicalWorktreeRoot)) {
        return makeBlockedOrFailed({
          status: "BLOCKED",
          errorCode: "UNITY_LEASE_INVALID",
          projectMetadata,
          summary: `Authorized worktree path "${input.authorization.worktreePath}" does not match target Unity worktree "${projectMetadata.canonicalWorktreeRoot}".`
        });
      }

      if (this.#specAuthorizer !== undefined) {
        const specCheck = await this.#specAuthorizer.verifyApprovedSpecRevision({
          projectId: input.authorization.projectId,
          featureRecordId: input.authorization.featureRecordId,
          specRevisionId: input.authorization.specRevisionId,
          specRevision: input.authorization.specRevision,
          expectedSnapshotHash: input.authorization.expectedSnapshotHash
        });
        if (!specCheck.approved) {
          return makeBlockedOrFailed({
            status: "BLOCKED",
            errorCode: "UNITY_SPEC_NOT_APPROVED",
            projectMetadata,
            summary: `Refused Unity "${input.operation}": ${specCheck.reason}`
          });
        }
      }

      if (this.#leaseAuthorizer !== undefined) {
        const leaseCheck = await this.#leaseAuthorizer.verifyActiveLease({
          slotId: input.authorization.slotId,
          worktreePath: projectMetadata.canonicalWorktreeRoot,
          leaseId: input.authorization.leaseId,
          holderId: input.authorization.holderId,
          fencingToken: input.authorization.fencingToken,
          taskId: input.authorization.taskId,
          attemptId: input.authorization.attemptId,
          phase: "pre_execution"
        });
        if (!leaseCheck.valid) {
          return makeBlockedOrFailed({
            status: "BLOCKED",
            errorCode: "UNITY_LEASE_INVALID",
            projectMetadata,
            summary: `Refused Unity "${input.operation}": ${leaseCheck.reason}`
          });
        }
      }
    }

    if (!projectMetadata.factoryBuilderScriptPresent) {
      return makeBlockedOrFailed({
        status: "BLOCKED",
        errorCode: "UNITY_BUILDER_SCRIPT_MISSING",
        projectMetadata,
        summary: `Required C# Editor Builder script "Assets/Editor/FactoryBuilder.cs" is missing in Unity project "${projectMetadata.canonicalProjectRoot}".`
      });
    }

    const envReport = this.inspectEnvironment({
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath ?? this.#config.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion ?? this.#config.expectedEditorVersion
    });

    if (!envReport.executableAvailable || envReport.executablePath === null) {
      return makeBlockedOrFailed({
        status: "BLOCKED",
        errorCode: envReport.errorCode ?? "UNITY_EXECUTABLE_NOT_CONFIGURED",
        projectMetadata,
        summary:
          envReport.blockers[0] ??
          "Unity executable is not configured or unavailable; cannot invoke Unity Editor."
      });
    }

    if (envReport.versionVerification === "mismatch") {
      return makeBlockedOrFailed({
        status: "BLOCKED",
        errorCode: "UNITY_VERSION_MISMATCH",
        projectMetadata,
        summary: envReport.versionDetail
      });
    }

    const expectedVersion =
      input.expectedEditorVersion?.trim() ||
      this.#config.expectedEditorVersion?.trim() ||
      projectMetadata.projectVersion.editorVersion;

    const exeVersionHint = parseUnityEditorVersionFromPath(envReport.executablePath);
    if (exeVersionHint !== null) {
      const hintMatch = compareUnityEditorVersions(expectedVersion, exeVersionHint);
      if (!hintMatch.compatible) {
        return makeBlockedOrFailed({
          status: "BLOCKED",
          errorCode: "UNITY_VERSION_MISMATCH",
          projectMetadata,
          summary: hintMatch.reason
        });
      }
    }

    // 4. Single-Unity-process ownership guard (fail closed).
    const activeProcessCheck = await this.#ensureNoActiveUnityProcess(projectMetadata);
    if (!activeProcessCheck.ok) {
      return makeBlockedOrFailed({
        status: "BLOCKED",
        errorCode: activeProcessCheck.code,
        projectMetadata,
        summary: activeProcessCheck.reason
      });
    }

    // 5. Build and strictly validate versioned job descriptor BEFORE spawning Unity.
    let jobDescriptor: FactoryBuilderJobDescriptor;
    try {
      jobDescriptor = input.buildDescriptor({
        invocationId,
        expectedVersion,
        projectMetadata,
        taskScope
      });
    } catch (error) {
      if (error instanceof UnityRunnerError) {
        return makeBlockedOrFailed({
          status: error.status === "PASS" ? "FAIL" : error.status,
          errorCode: error.code,
          projectMetadata,
          summary: error.message
        });
      }
      const detail = error instanceof Error ? error.message : "Invalid job descriptor";
      return makeBlockedOrFailed({
        status: "FAIL",
        errorCode: "UNITY_JOB_INVALID",
        projectMetadata,
        summary: detail
      });
    }

    // 6. Prepare isolated per-invocation temp files outside Assets/ and Library/.
    const baseTempRoot = resolve(this.#config.logDirectory ?? tmpdir());
    mkdirSync(baseTempRoot, { recursive: true });
    const invocationTempDir = resolve(baseTempRoot, `factory-unity-job-${invocationId}`);
    mkdirSync(invocationTempDir, { recursive: true });

    const tempJobPath = resolve(invocationTempDir, "job.json");
    const tempResultPath = resolve(invocationTempDir, "result.json");
    const tempLogPath = resolve(invocationTempDir, "editor.log");

    writeFileSync(tempJobPath, `${JSON.stringify(jobDescriptor, null, 2)}\n`, "utf8");

    const args: string[] = ["-batchmode", "-quit"];
    if (this.#config.noGraphics === true) {
      args.push("-nographics");
    }
    if (input.operation === "build_android") {
      args.push("-buildTarget", "Android");
    } else if (input.operation === "export_ios") {
      args.push("-buildTarget", "iOS");
    }
    args.push(
      "-projectPath",
      projectMetadata.canonicalProjectRoot,
      "-executeMethod",
      executeMethod,
      "-logFile",
      tempLogPath,
      "-factoryJobFile",
      tempJobPath,
      "-factoryResultFile",
      tempResultPath,
      "-factoryInvocationId",
      invocationId
    );

    let keepTempDir = false;
    try {
      const proc = await this.#processRunner.run(envReport.executablePath, args, {
        cwd: projectMetadata.canonicalProjectRoot,
        timeoutMs,
        envProfile: "unity_execution",
        ...(this.#config.env !== undefined ? { sourceEnv: this.#config.env } : {}),
        ...(abortSignal !== undefined ? { abortSignal } : {})
      });

      const logText = existsSync(tempLogPath)
        ? (() => {
            try {
              return readFileSync(tempLogPath, "utf8");
            } catch {
              return "";
            }
          })()
        : "";

      const rawResultJson = existsSync(tempResultPath)
        ? (() => {
            try {
              return readFileSync(tempResultPath, "utf8");
            } catch {
              return null;
            }
          })()
        : null;

      const parsedResult =
        rawResultJson !== null
          ? parseAndVerifyFactoryBuilderResult(rawResultJson, {
              invocationId,
              operation: input.operation
            })
          : null;

      const validBuilderResult =
        parsedResult !== null && parsedResult.ok ? parsedResult.result : null;

      const builderErrorsText =
        validBuilderResult !== null && validBuilderResult.errors.length > 0
          ? validBuilderResult.errors.map((e) => `[FactoryBuilder:ERROR] ${e}`).join("\n")
          : "";

      const combinedOutput = [builderErrorsText, proc.stderr, proc.stdout, logText]
        .filter((s) => s.length > 0)
        .join("\n");
      const hasOutput = combinedOutput.trim().length > 0;

      const buildDiagnostics = (): UnityDiagnosticSliceResult | null =>
        hasOutput
          ? extractBoundedUnityDiagnostics({
              rawOutput: combinedOutput,
              maxBytes: errorSliceMaxBytes,
              ...(taskScope !== undefined ? { taskScopePrefixes: taskScope } : {}),
              knownSecrets
            })
          : null;

      const failWithTempPolicy = (params: Parameters<typeof makeBlockedOrFailed>[0]) => {
        keepTempDir = this.#config.preserveTempFilesOnFailure === true;
        return makeBlockedOrFailed({
          ...params,
          projectMetadata,
          jobDescriptor,
          builderResult: params.builderResult ?? validBuilderResult,
          preservedTempDir: keepTempDir ? invocationTempDir : null
        });
      };

      // 7. Classify process termination truthfully (M-05 semantics).
      if (proc.aborted === true || proc.terminationKind === "aborted") {
        return failWithTempPolicy({
          status: "BLOCKED",
          errorCode: "UNITY_EXECUTION_ABORTED",
          executed: proc.executed,
          exitCode: null,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind: "aborted",
          summary: `Unity ${executeMethod} aborted: ${proc.spawnError ?? abortReasonMessage(abortSignal, knownSecrets)}`,
          diagnostics: buildDiagnostics()
        });
      }

      if (proc.timedOut === true || proc.terminationKind === "timed_out") {
        return failWithTempPolicy({
          status: "BLOCKED",
          errorCode: "UNITY_EXECUTION_TIMED_OUT",
          executed: true,
          exitCode: proc.exitCode,
          durationMs: proc.durationMs,
          timedOut: true,
          terminationKind: "timed_out",
          summary: `Unity ${executeMethod} timed out after ${proc.durationMs}ms (limit ${timeoutMs}ms); refusing PASS.`,
          diagnostics: buildDiagnostics()
        });
      }

      if (!proc.executed || proc.terminationKind === "spawn_failed") {
        return failWithTempPolicy({
          status: "BLOCKED",
          errorCode: "UNITY_EXECUTION_FAILED",
          executed: false,
          exitCode: null,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind: "spawn_failed",
          summary: `Failed to spawn Unity executable "${envReport.executablePath}": ${proc.spawnError ?? "spawn error"}.`,
          diagnostics: null
        });
      }

      if (proc.exitCode !== 0 || proc.terminationKind === "signal_terminated") {
        const terminationKind: ProcessTerminationKind =
          proc.terminationKind === "signal_terminated" ? "signal_terminated" : "non_zero_exit";
        const resultStatus =
          validBuilderResult?.status === "BLOCKED" ? "BLOCKED" : "FAIL";
        const resultReason =
          validBuilderResult !== null && validBuilderResult.summary.trim().length > 0
            ? validBuilderResult.summary
            : validBuilderResult !== null && validBuilderResult.errors.length > 0
              ? validBuilderResult.errors[0]!
              : `Unity ${executeMethod} exited with code ${String(proc.exitCode)}.`;
        return failWithTempPolicy({
          status: resultStatus,
          errorCode: "UNITY_EXECUTION_FAILED",
          executed: true,
          exitCode: proc.exitCode,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind,
          summary: resultReason,
          diagnostics: extractBoundedUnityDiagnostics({
            rawOutput: hasOutput ? combinedOutput : resultReason,
            maxBytes: errorSliceMaxBytes,
            ...(taskScope !== undefined ? { taskScopePrefixes: taskScope } : {}),
            knownSecrets
          })
        });
      }

      // 8. Exit code 0 is NEVER sufficient alone: machine-readable result marker MUST exist and match invocationId.
      if (rawResultJson === null || parsedResult === null) {
        return failWithTempPolicy({
          status: "FAIL",
          errorCode: "UNITY_RESULT_MISSING",
          executed: true,
          exitCode: 0,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind: "succeeded",
          summary: `Unity ${executeMethod} exited 0 without producing expected result file for invocation "${invocationId}"; refusing false PASS.`,
          diagnostics: buildDiagnostics()
        });
      }

      if (!parsedResult.ok) {
        return failWithTempPolicy({
          status: "FAIL",
          errorCode: parsedResult.code,
          executed: true,
          exitCode: 0,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind: "succeeded",
          summary: parsedResult.reason,
          diagnostics: buildDiagnostics()
        });
      }

      const builderResult = parsedResult.result;
      if (!builderResult.succeeded || builderResult.status !== "PASS") {
        return failWithTempPolicy({
          status: builderResult.status === "BLOCKED" ? "BLOCKED" : "FAIL",
          errorCode: "UNITY_EXECUTION_FAILED",
          executed: true,
          exitCode: 0,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind: "succeeded",
          builderResult,
          summary:
            builderResult.summary ||
            builderResult.errors[0] ||
            `Unity ${executeMethod} reported status=${builderResult.status}.`,
          diagnostics: buildDiagnostics()
        });
      }

      // 9. Verify runtime Unity Editor version reported by Unity matches expected project version.
      const runtimeVersionCheck = compareUnityEditorVersions(
        expectedVersion,
        builderResult.unityVersion
      );
      if (!runtimeVersionCheck.compatible) {
        return failWithTempPolicy({
          status: "BLOCKED",
          errorCode: "UNITY_VERSION_MISMATCH",
          executed: true,
          exitCode: 0,
          durationMs: proc.durationMs,
          timedOut: false,
          terminationKind: "succeeded",
          builderResult,
          summary: runtimeVersionCheck.reason,
          diagnostics: buildDiagnostics()
        });
      }

      // 10. Post-execution lease fencing verification before recording provenance receipts.
      let provenanceReceipt: unknown | null = null;
      if (input.authorization.mode === "authorized_task") {
        if (this.#leaseAuthorizer !== undefined) {
          const postLeaseCheck = await this.#leaseAuthorizer.verifyActiveLease({
            slotId: input.authorization.slotId,
            worktreePath: projectMetadata.canonicalWorktreeRoot,
            leaseId: input.authorization.leaseId,
            holderId: input.authorization.holderId,
            fencingToken: input.authorization.fencingToken,
            taskId: input.authorization.taskId,
            attemptId: input.authorization.attemptId,
            phase: "post_execution"
          });
          if (!postLeaseCheck.valid) {
            return failWithTempPolicy({
              status: "BLOCKED",
              errorCode: "UNITY_LEASE_INVALID",
              executed: true,
              exitCode: 0,
              durationMs: proc.durationMs,
              timedOut: false,
              terminationKind: "succeeded",
              builderResult,
              summary: `Worktree lease/fencing verification failed after Unity ${executeMethod}: ${postLeaseCheck.reason}`,
              diagnostics: buildDiagnostics()
            });
          }
        }

        // 11. Issue trusted Unity provenance receipt ONLY for verified Unity-generated .unity/.prefab/.meta outputs.
        if (isMutatingOperation(input.operation) && this.#provenanceRecorder !== undefined) {
          const affectedRepoPaths = new Set<string>();
          for (const artifact of builderResult.outputs) {
            const candidateAssetRel = toRepoRelativeUnityPath(
              projectMetadata.projectRelativePath,
              artifact.path
            );
            if (isUnityProvenanceRelevantPath(candidateAssetRel)) {
              const check = inspectRelativePathInCanonicalRoot(
                projectMetadata.canonicalWorktreeRoot,
                candidateAssetRel
              );
              if (!check.safe || !check.exists || check.leafKind !== "file") {
                return failWithTempPolicy({
                  status: "FAIL",
                  errorCode: "UNITY_PROVENANCE_RECORDING_FAILED",
                  executed: true,
                  exitCode: 0,
                  durationMs: proc.durationMs,
                  timedOut: false,
                  terminationKind: "succeeded",
                  builderResult,
                  summary: `Unity reported output "${candidateAssetRel}", but it could not be verified as a regular non-symlink file inside the canonical worktree.`
                });
              }
              affectedRepoPaths.add(candidateAssetRel);
            }

            if (artifact.metaPath !== null && artifact.metaPath.length > 0) {
              const candidateMetaRel = toRepoRelativeUnityPath(
                projectMetadata.projectRelativePath,
                artifact.metaPath
              );
              if (isUnityProvenanceRelevantPath(candidateMetaRel)) {
                const check = inspectRelativePathInCanonicalRoot(
                  projectMetadata.canonicalWorktreeRoot,
                  candidateMetaRel
                );
                if (!check.safe || !check.exists || check.leafKind !== "file") {
                  return failWithTempPolicy({
                    status: "FAIL",
                    errorCode: "UNITY_PROVENANCE_RECORDING_FAILED",
                    executed: true,
                    exitCode: 0,
                    durationMs: proc.durationMs,
                    timedOut: false,
                    terminationKind: "succeeded",
                    builderResult,
                    summary: `Unity reported metadata file "${candidateMetaRel}", but it could not be verified as a regular non-symlink file inside the canonical worktree.`
                  });
                }
                affectedRepoPaths.add(candidateMetaRel);
              }
            }
          }

          if (affectedRepoPaths.size > 0) {
            try {
              provenanceReceipt = this.#provenanceRecorder.issueTrustedReceipt({
                taskId: input.authorization.taskId,
                attemptId: input.authorization.attemptId,
                specRevisionId: input.authorization.specRevisionId,
                worktreePath: projectMetadata.canonicalWorktreeRoot,
                operationKind:
                  input.operation === "import_assets"
                    ? "unity_batchmode_import"
                    : "unity_batchmode_builder",
                executionLabel: `${executeMethod}:${invocationId}`,
                unityExitCode: 0,
                affectedPaths: [...affectedRepoPaths].sort((a, b) => a.localeCompare(b))
              });
            } catch (error) {
              const detail = error instanceof Error ? error.message : "provenance receipt error";
              return failWithTempPolicy({
                status: "FAIL",
                errorCode: "UNITY_PROVENANCE_RECORDING_FAILED",
                executed: true,
                exitCode: 0,
                durationMs: proc.durationMs,
                timedOut: false,
                terminationKind: "succeeded",
                builderResult,
                summary: `Unity ${executeMethod} succeeded, but trusted provenance receipt issuance failed: ${detail}`
              });
            }
          }
        }
      }

      return {
        operation: input.operation,
        executeMethod,
        invocationId,
        status: "PASS",
        executed: true,
        exitCode: 0,
        durationMs: proc.durationMs,
        timedOut: false,
        terminationKind: "succeeded",
        errorCode: null,
        summary:
          builderResult.summary ||
          `Unity ${executeMethod} completed with exit code 0 and verified invocation marker.`,
        projectMetadata,
        jobDescriptor,
        builderResult,
        diagnostics: null,
        provenanceReceipt,
        preservedTempDir: null
      };
    } finally {
      if (!keepTempDir) {
        try {
          rmSync(invocationTempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors on temporarily locked Windows files.
        }
      }
    }
  }
}
