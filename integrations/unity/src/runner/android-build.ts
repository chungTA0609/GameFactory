import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type {
  ProcessTerminationKind,
  UnityAndroidOutputFormat,
  UnityVerificationStatus
} from "@game-factory/contracts";
import type { UnityCliAdapter } from "./adapter.js";
import { DefaultUnityProcessRunner } from "./process-runner.js";
import type {
  UnityCommandProcessRunner,
  UnityEnvironmentReport,
  UnityExecutionAuthorization,
  UnityOperationExecutionResult
} from "./types.js";

export type ToolchainComponentStatus =
  | "AVAILABLE"
  | "MISSING"
  | "INCOMPATIBLE"
  | "NOT_VERIFIED"
  | "BLOCKED";

export type AndroidBuildConfiguration = "development" | "release_candidate";

export interface ToolchainComponentCheck {
  readonly component:
    | "unity_editor"
    | "unity_project"
    | "unity_android_module"
    | "android_sdk"
    | "android_ndk"
    | "jdk"
    | "adb"
    | "zipalign"
    | "apksigner"
    | "jarsigner"
    | "keytool";
  readonly status: ToolchainComponentStatus;
  readonly resolvedPath: string | null;
  readonly versionInfo: string | null;
  readonly detail: string;
}

export interface AndroidToolchainReport {
  readonly overallStatus: "AVAILABLE" | "BLOCKED" | "NOT_VERIFIED";
  readonly checkedAtUtc: string;
  readonly unityEnvironment: UnityEnvironmentReport | null;
  readonly components: readonly ToolchainComponentCheck[];
  readonly blockers: readonly string[];
}

export interface InspectAndroidToolchainInput {
  readonly worktreePath?: string;
  readonly unityProjectPath?: string;
  readonly unityExecutablePath?: string;
  readonly expectedEditorVersion?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly processRunner?: UnityCommandProcessRunner;
  readonly unityAdapter?: UnityCliAdapter;
}

export interface AndroidBuildMetadataPort {
  recordInternalAndroidBuild(record: AndroidBuildResult): Promise<void>;
}

export interface InternalAndroidBuildRequest {
  readonly worktreePath: string;
  readonly unityProjectPath?: string;
  readonly unityExecutablePath?: string;
  readonly expectedEditorVersion?: string;
  readonly authorization: Extract<UnityExecutionAuthorization, { readonly mode: "authorized_task" }>;
  readonly outputDirectory: string;
  readonly outputFilename?: string;
  readonly outputFormat: UnityAndroidOutputFormat;
  readonly scenes?: readonly string[];
  readonly development?: boolean;
  readonly allowDebugging?: boolean;
  readonly allowOverwrite?: boolean;
  readonly timeoutMs?: number;
  /** Optional pre-build compile gate (defaults to true so import+compile run before BuildPlayer). */
  readonly runPreBuildCompileCheck?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly metadataPort?: AndroidBuildMetadataPort;
}

export interface AndroidBuildArtifactInfo {
  readonly format: UnityAndroidOutputFormat;
  readonly filePath: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly modifiedAtUtc: string;
}

export interface AndroidBuildResult {
  readonly status: UnityVerificationStatus;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly terminationKind: ProcessTerminationKind | null;
  readonly errorCode: string | null;
  readonly summary: string;
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly snapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly targetPlatform: "android";
  readonly outputFormat: UnityAndroidOutputFormat;
  readonly developmentBuild: boolean;
  /**
   * Authoritative Unity build configuration, strictly distinct from cryptographic signing state (V3R-001):
   * - `"development"`: `BuildOptions.Development` enabled (NOT eligible for production signing).
   * - `"release_candidate"`: non-development build (`BuildOptions.Development` disabled), still
   *   initially signed with Unity's default debug key (`useCustomKeystore = false`) until controlled re-signing.
   */
  readonly buildConfiguration: AndroidBuildConfiguration;
  /**
   * Cryptographic signing state produced by Unity `FactoryBuilder.BuildAndroid`:
   * always `"debug_internal"` because `PlayerSettings.Android.useCustomKeystore = false` causes
   * Unity to sign both development and non-development builds with Unity's default debug key (V3R-001).
   * Internal Android pipeline NEVER performs production keystore signing (FCT-P2-03) or publishing.
   */
  readonly signingStatus: "debug_internal";
  readonly productionSigned: false;
  readonly published: false;
  readonly humanReviewCompleted: false;
  readonly unityEditorVersion: string | null;
  readonly toolchain: AndroidToolchainReport;
  readonly preBuildCompileOutcome: UnityVerificationStatus | "SKIPPED";
  readonly unityOperation: UnityOperationExecutionResult | null;
  readonly artifact: AndroidBuildArtifactInfo | null;
  readonly errorSlice: string | null;
  readonly startedAtUtc: string;
  readonly finishedAtUtc: string;
  readonly durationMs: number;
}

function firstNonEmptyLine(text: string): string | null {
  const line = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? null;
}

function findNewestBuildToolsBinary(androidSdk: string, binaryName: string): string | null {
  const buildToolsDir = resolve(androidSdk, "build-tools");
  if (!existsSync(buildToolsDir)) {
    return null;
  }
  try {
    const entries = readdirSync(buildToolsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const versionDir of entries) {
      const candidate = resolve(buildToolsDir, versionDir, binaryName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function findAndroidNdkDirectory(
  env: Readonly<Record<string, string | undefined>>,
  androidSdk: string | undefined
): string | null {
  const explicit = env["ANDROID_NDK_HOME"] ?? env["ANDROID_NDK_ROOT"];
  if (explicit !== undefined && explicit.trim().length > 0 && existsSync(explicit.trim())) {
    return resolve(explicit.trim());
  }
  if (androidSdk !== undefined && existsSync(resolve(androidSdk, "ndk"))) {
    try {
      const versions = readdirSync(resolve(androidSdk, "ndk"), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (versions[0] !== undefined) {
        return resolve(androidSdk, "ndk", versions[0]);
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/**
 * Deterministic Android build toolchain inspector (FCT-P2-01).
 * Uses real runtime probes where available and NEVER treats directory existence alone as
 * authoritative Unity build verification.
 */
export async function inspectAndroidToolchain(
  input: InspectAndroidToolchainInput = {}
): Promise<AndroidToolchainReport> {
  const env = input.env ?? process.env;
  const runner = input.processRunner ?? new DefaultUnityProcessRunner();
  const components: ToolchainComponentCheck[] = [];
  const blockers: string[] = [];

  let unityEnv: UnityEnvironmentReport | null = null;
  if (input.unityAdapter !== undefined && input.worktreePath !== undefined) {
    unityEnv = input.unityAdapter.inspectEnvironment({
      worktreePath: input.worktreePath,
      unityProjectPath: input.unityProjectPath,
      unityExecutablePath: input.unityExecutablePath,
      expectedEditorVersion: input.expectedEditorVersion,
      requestedBuildTargets: ["android"]
    });

    components.push({
      component: "unity_editor",
      status: !unityEnv.executableAvailable
        ? "MISSING"
        : unityEnv.versionVerification === "mismatch"
          ? "INCOMPATIBLE"
          : unityEnv.versionVerification === "verified_by_editor_api"
            ? "AVAILABLE"
            : "NOT_VERIFIED",
      resolvedPath: unityEnv.executablePath,
      versionInfo: unityEnv.detectedEditorVersionHint,
      detail: unityEnv.executableAvailable
        ? `Unity executable located (versionVerification=${unityEnv.versionVerification}); real batchmode invocation still required for authoritative verification.`
        : `Unity Editor executable unavailable (${unityEnv.errorCode ?? "UNITY_EXECUTABLE_NOT_CONFIGURED"}).`
    });
    if (!unityEnv.executableAvailable || unityEnv.versionVerification === "mismatch") {
      blockers.push(components[components.length - 1]!.detail);
    }

    components.push({
      component: "unity_project",
      status: unityEnv.projectValid ? "AVAILABLE" : "BLOCKED",
      resolvedPath: unityEnv.projectMetadata?.canonicalProjectRoot ?? null,
      versionInfo: unityEnv.projectMetadata?.projectVersion.editorVersion ?? null,
      detail: unityEnv.projectValid
        ? `Valid Unity project (${unityEnv.projectMetadata?.projectVersion.editorVersion ?? "unknown version"}).`
        : `Unity project invalid or missing ProjectSettings/ProjectVersion.txt (${unityEnv.blockers.join("; ") || "unverified"}).`
    });
    if (!unityEnv.projectValid) {
      blockers.push(components[components.length - 1]!.detail);
    }

    const androidMod = unityEnv.buildTargetModules.find((m) => m.target === "android");
    const modStatus: ToolchainComponentStatus =
      androidMod === undefined
        ? "NOT_VERIFIED"
        : androidMod.state === "verified_by_editor_api"
          ? "AVAILABLE"
          : androidMod.state === "installed_unverified_by_editor"
            ? "NOT_VERIFIED"
            : androidMod.state === "unavailable"
              ? "MISSING"
              : "NOT_VERIFIED";
    components.push({
      component: "unity_android_module",
      status: modStatus,
      resolvedPath: androidMod?.evidencePath ?? null,
      versionInfo: null,
      detail:
        androidMod?.detail ??
        "Unity Android Build Support module not verified by Unity Editor API yet."
    });
    if (modStatus === "MISSING") {
      blockers.push(components[components.length - 1]!.detail);
    }
  } else {
    const exe = input.unityExecutablePath ?? env["UNITY_EXECUTABLE_PATH"];
    const hasExe = exe !== undefined && exe.trim().length > 0 && existsSync(exe.trim());
    components.push({
      component: "unity_editor",
      status: hasExe ? "NOT_VERIFIED" : "MISSING",
      resolvedPath: hasExe ? resolve(exe!.trim()) : null,
      versionInfo: null,
      detail: hasExe
        ? "Unity executable path exists on disk, but batchmode execution has not been verified in this probe."
        : "Unity Editor executable path is missing or not configured."
    });
    if (!hasExe) {
      blockers.push(components[components.length - 1]!.detail);
    }
  }

  const androidSdkRaw = env["ANDROID_HOME"] ?? env["ANDROID_SDK_ROOT"];
  const androidSdkExists =
    androidSdkRaw !== undefined &&
    androidSdkRaw.trim().length > 0 &&
    existsSync(androidSdkRaw.trim());
  const androidSdkPath = androidSdkExists ? resolve(androidSdkRaw!.trim()) : null;

  components.push({
    component: "android_sdk",
    status: androidSdkExists ? "AVAILABLE" : "MISSING",
    resolvedPath: androidSdkPath,
    versionInfo: null,
    detail: androidSdkExists
      ? `Android SDK directory configured at "${androidSdkPath}".`
      : "ANDROID_HOME / ANDROID_SDK_ROOT is unset or directory does not exist."
  });
  if (!androidSdkExists) {
    blockers.push("Android SDK root (ANDROID_HOME / ANDROID_SDK_ROOT) is missing.");
  }

  const ndkPath = findAndroidNdkDirectory(env, androidSdkPath ?? undefined);
  components.push({
    component: "android_ndk",
    status: ndkPath !== null ? "AVAILABLE" : "MISSING",
    resolvedPath: ndkPath,
    versionInfo: ndkPath !== null ? basename(ndkPath) : null,
    detail:
      ndkPath !== null
        ? `Android NDK located at "${ndkPath}".`
        : "Android NDK not found (set ANDROID_NDK_HOME or install under <ANDROID_SDK>/ndk/)."
  });
  if (ndkPath === null) {
    blockers.push("Android NDK is missing (required for IL2CPP Android builds).");
  }

  const javaHome = env["JAVA_HOME"];
  const javaBin =
    javaHome !== undefined &&
    javaHome.trim().length > 0 &&
    existsSync(resolve(javaHome.trim(), "bin", process.platform === "win32" ? "java.exe" : "java"))
      ? resolve(javaHome.trim(), "bin", process.platform === "win32" ? "java.exe" : "java")
      : "java";
  const javaProbe = await runner.run(javaBin, ["-version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  const javaVer = firstNonEmptyLine(javaProbe.stderr || javaProbe.stdout);
  const jdkAvailable = javaProbe.executed && javaProbe.exitCode === 0;
  components.push({
    component: "jdk",
    status: jdkAvailable ? "AVAILABLE" : "MISSING",
    resolvedPath: javaHome ? resolve(javaHome) : jdkAvailable ? javaBin : null,
    versionInfo: jdkAvailable ? javaVer : null,
    detail: jdkAvailable
      ? `JDK verified (${javaVer ?? "java exited 0"}).`
      : `JDK unavailable (${javaProbe.spawnError ?? `exit ${String(javaProbe.exitCode)}`}).`
  });
  if (!jdkAvailable) {
    blockers.push("JDK (java) is unavailable on PATH / JAVA_HOME.");
  }

  const adbName = process.platform === "win32" ? "adb.exe" : "adb";
  const adbExe =
    androidSdkPath !== null && existsSync(resolve(androidSdkPath, "platform-tools", adbName))
      ? resolve(androidSdkPath, "platform-tools", adbName)
      : "adb";
  const adbProbe = await runner.run(adbExe, ["version"], { cwd: process.cwd(), timeoutMs: 10_000 });
  const adbAvailable = adbProbe.executed && adbProbe.exitCode === 0;
  components.push({
    component: "adb",
    status: adbAvailable ? "AVAILABLE" : "MISSING",
    resolvedPath: adbAvailable ? adbExe : null,
    versionInfo: adbAvailable ? firstNonEmptyLine(adbProbe.stdout) : null,
    detail: adbAvailable
      ? `adb verified (${firstNonEmptyLine(adbProbe.stdout) ?? "exited 0"}).`
      : `adb unavailable (${adbProbe.spawnError ?? `exit ${String(adbProbe.exitCode)}`}).`
  });

  const zipalignName = process.platform === "win32" ? "zipalign.exe" : "zipalign";
  const zipalignPath =
    androidSdkPath !== null ? findNewestBuildToolsBinary(androidSdkPath, zipalignName) : null;
  components.push({
    component: "zipalign",
    status: zipalignPath !== null ? "AVAILABLE" : "MISSING",
    resolvedPath: zipalignPath,
    versionInfo: zipalignPath !== null ? basename(dirname(zipalignPath)) : null,
    detail:
      zipalignPath !== null
        ? `zipalign located under build-tools (${basename(dirname(zipalignPath))}).`
        : "zipalign not found under Android SDK build-tools (required before apksigner for production APK signing in FCT-P2-03)."
  });

  const apksignerName = process.platform === "win32" ? "apksigner.bat" : "apksigner";
  const apksignerPath =
    androidSdkPath !== null ? findNewestBuildToolsBinary(androidSdkPath, apksignerName) : null;
  components.push({
    component: "apksigner",
    status: apksignerPath !== null ? "AVAILABLE" : "MISSING",
    resolvedPath: apksignerPath,
    versionInfo: apksignerPath !== null ? basename(dirname(apksignerPath)) : null,
    detail:
      apksignerPath !== null
        ? `apksigner located under build-tools (${basename(dirname(apksignerPath))}).`
        : "apksigner not found under Android SDK build-tools (required for production APK signing in FCT-P2-03)."
  });

  const jarsignerName = process.platform === "win32" ? "jarsigner.exe" : "jarsigner";
  const jarsignerExe =
    javaHome !== undefined &&
    javaHome.trim().length > 0 &&
    existsSync(resolve(javaHome.trim(), "bin", jarsignerName))
      ? resolve(javaHome.trim(), "bin", jarsignerName)
      : "jarsigner";
  const jarsignerProbe = await runner.run(jarsignerExe, ["-help"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  const jarsignerAvailable = jarsignerProbe.executed && jarsignerProbe.exitCode === 0;
  components.push({
    component: "jarsigner",
    status: jarsignerAvailable ? "AVAILABLE" : "MISSING",
    resolvedPath: jarsignerAvailable ? jarsignerExe : null,
    versionInfo: null,
    detail: jarsignerAvailable
      ? "jarsigner CLI available (for AAB signing in FCT-P2-03)."
      : "jarsigner CLI unavailable (required for production AAB signing in FCT-P2-03)."
  });

  const keytoolName = process.platform === "win32" ? "keytool.exe" : "keytool";
  const keytoolExe =
    javaHome !== undefined &&
    javaHome.trim().length > 0 &&
    existsSync(resolve(javaHome.trim(), "bin", keytoolName))
      ? resolve(javaHome.trim(), "bin", keytoolName)
      : "keytool";
  const keytoolProbe = await runner.run(keytoolExe, ["-help"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  const keytoolAvailable = keytoolProbe.executed && keytoolProbe.exitCode === 0;
  components.push({
    component: "keytool",
    status: keytoolAvailable ? "AVAILABLE" : "MISSING",
    resolvedPath: keytoolAvailable ? keytoolExe : null,
    versionInfo: null,
    detail: keytoolAvailable
      ? "keytool CLI available (for signer certificate inspection in FCT-P2-03)."
      : "keytool CLI unavailable (recommended for independent AAB signer certificate cross-checking)."
  });

  const hasHardBlocker = blockers.length > 0;
  const hasNotVerified = components.some(
    (c) =>
      (c.component === "unity_editor" || c.component === "unity_android_module") &&
      c.status === "NOT_VERIFIED"
  );

  return {
    overallStatus: hasHardBlocker ? "BLOCKED" : hasNotVerified ? "NOT_VERIFIED" : "AVAILABLE",
    checkedAtUtc: new Date().toISOString(),
    unityEnvironment: unityEnv,
    components,
    blockers
  };
}

/**
 * Deterministic Zero-LLM Internal Android APK/AAB Build Pipeline (FCT-P2-01).
 *
 * Guarantees:
 * - Reuses P1-03 `UnityCliAdapter` + `FactoryBuilder.BuildAndroid` (exact spec, lease, and worktree guards).
 * - Enforces debug-only internal builds (`productionSigned: false`, `published: false`).
 * - Verifies output file existence, non-zero byte length, and freshness after build start.
 * - Computes SHA-256 over the built APK/AAB and optionally persists metadata via `metadataPort`.
 * - Never sends full logs to LLMs and never marks Human Review Completed.
 */
export class AndroidBuildPipeline {
  readonly #unityAdapter: UnityCliAdapter;
  readonly #processRunner: UnityCommandProcessRunner;

  public constructor(deps: {
    readonly unityAdapter: UnityCliAdapter;
    readonly processRunner?: UnityCommandProcessRunner;
  }) {
    this.#unityAdapter = deps.unityAdapter;
    this.#processRunner = deps.processRunner ?? new DefaultUnityProcessRunner();
  }

  public async buildInternalAndroid(
    request: InternalAndroidBuildRequest
  ): Promise<AndroidBuildResult> {
    const startedMs = Date.now();
    const startedAtUtc = new Date(startedMs).toISOString();
    const development = request.development ?? true;
    const ext = request.outputFormat === "aab" ? ".aab" : ".apk";
    const defaultName = `${request.authorization.taskKey.toLowerCase()}-${request.authorization.specRevision}-internal${ext}`;
    const outputFileName = request.outputFilename ?? defaultName;
    const outputFilePath = resolve(request.outputDirectory, outputFileName);

    const finish = async (partial: {
      readonly status: UnityVerificationStatus;
      readonly executed: boolean;
      readonly exitCode: number | null;
      readonly terminationKind: ProcessTerminationKind | null;
      readonly errorCode: string | null;
      readonly summary: string;
      readonly unityEditorVersion: string | null;
      readonly toolchain: AndroidToolchainReport;
      readonly preBuildCompileOutcome: UnityVerificationStatus | "SKIPPED";
      readonly unityOperation: UnityOperationExecutionResult | null;
      readonly artifact: AndroidBuildArtifactInfo | null;
      readonly errorSlice: string | null;
    }): Promise<AndroidBuildResult> => {
      const finishedMs = Date.now();
      const result: AndroidBuildResult = {
        status: partial.status,
        executed: partial.executed,
        exitCode: partial.exitCode,
        terminationKind: partial.terminationKind,
        errorCode: partial.errorCode,
        summary: partial.summary,
        projectId: request.authorization.projectId,
        featureRecordId: request.authorization.featureRecordId,
        specRevisionId: request.authorization.specRevisionId,
        specRevision: request.authorization.specRevision,
        snapshotHash: request.authorization.expectedSnapshotHash,
        taskId: request.authorization.taskId,
        taskKey: request.authorization.taskKey,
        attemptId: request.authorization.attemptId,
        targetPlatform: "android",
        outputFormat: request.outputFormat,
        developmentBuild: development,
        buildConfiguration: development ? "development" : "release_candidate",
        signingStatus: "debug_internal",
        productionSigned: false,
        published: false,
        humanReviewCompleted: false,
        unityEditorVersion: partial.unityEditorVersion,
        toolchain: partial.toolchain,
        preBuildCompileOutcome: partial.preBuildCompileOutcome,
        unityOperation: partial.unityOperation,
        artifact: partial.artifact,
        errorSlice: partial.errorSlice,
        startedAtUtc,
        finishedAtUtc: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs)
      };

      if (request.metadataPort !== undefined) {
        await request.metadataPort.recordInternalAndroidBuild(result);
      }
      return result;
    };

    // 1. Inspect toolchain & Unity environment before launching batchmode.
    const toolchain = await inspectAndroidToolchain({
      worktreePath: request.worktreePath,
      ...(request.unityProjectPath !== undefined
        ? { unityProjectPath: request.unityProjectPath }
        : {}),
      ...(request.unityExecutablePath !== undefined
        ? { unityExecutablePath: request.unityExecutablePath }
        : {}),
      ...(request.expectedEditorVersion !== undefined
        ? { expectedEditorVersion: request.expectedEditorVersion }
        : {}),
      ...(request.env !== undefined ? { env: request.env } : {}),
      processRunner: this.#processRunner,
      unityAdapter: this.#unityAdapter
    });

    const detectedVersion =
      toolchain.unityEnvironment?.projectMetadata?.projectVersion.editorVersion ??
      toolchain.unityEnvironment?.detectedEditorVersionHint ??
      null;

    if (toolchain.overallStatus === "BLOCKED") {
      return await finish({
        status: "BLOCKED",
        executed: false,
        exitCode: null,
        terminationKind: null,
        errorCode: "ANDROID_TOOLCHAIN_BLOCKED",
        summary: `Internal Android ${request.outputFormat.toUpperCase()} build blocked by toolchain/environment prerequisites: ${toolchain.blockers.join(" | ")}`,
        unityEditorVersion: detectedVersion,
        toolchain,
        preBuildCompileOutcome: "SKIPPED",
        unityOperation: null,
        artifact: null,
        errorSlice: null
      });
    }

    // 2. Optional Unity import + compile verification before BuildPlayer.
    let preBuildCompileOutcome: UnityVerificationStatus | "SKIPPED" = "SKIPPED";
    if (request.runPreBuildCompileCheck !== false) {
      const compileStage = await this.#unityAdapter.runBatchmodeCompile({
        unityExecutablePath: request.unityExecutablePath,
        unityProjectPath:
          toolchain.unityEnvironment?.projectMetadata?.canonicalProjectRoot ??
          request.unityProjectPath ??
          request.worktreePath,
        worktreePath: request.worktreePath,
        timeoutMs: request.timeoutMs ?? 10 * 60 * 1000,
        errorSliceMaxBytes: 8192,
        taskScope: request.authorization.taskScope ?? [],
        ...(request.authorization.abortSignal !== undefined
          ? { abortSignal: request.authorization.abortSignal }
          : {})
      });
      preBuildCompileOutcome =
        compileStage.outcome === "PASS"
          ? "PASS"
          : compileStage.outcome === "FAIL"
            ? "FAIL"
            : compileStage.outcome === "NOT_VERIFIED"
              ? "NOT_VERIFIED"
              : "BLOCKED";

      if (preBuildCompileOutcome !== "PASS") {
        return await finish({
          status: preBuildCompileOutcome,
          executed: compileStage.executed,
          exitCode: compileStage.exitCode,
          terminationKind: compileStage.terminationKind ?? null,
          errorCode:
            preBuildCompileOutcome === "FAIL"
              ? "ANDROID_PREBUILD_COMPILE_FAILED"
              : "ANDROID_PREBUILD_COMPILE_BLOCKED",
          summary: `Pre-build Unity import/compile gate ended with ${preBuildCompileOutcome}: ${compileStage.reason}`,
          unityEditorVersion: detectedVersion,
          toolchain,
          preBuildCompileOutcome,
          unityOperation: null,
          artifact: null,
          errorSlice: compileStage.diagnostics?.formattedPayload ?? null
        });
      }
    }

    // 3. Execute authorized UnityCliAdapter.buildAndroid (reuses spec, lease, worktree, single-Unity guards).
    const buildStartMs = Date.now();
    const unityOp = await this.#unityAdapter.buildAndroid({
      worktreePath: request.worktreePath,
      unityProjectPath: request.unityProjectPath,
      unityExecutablePath: request.unityExecutablePath,
      expectedEditorVersion: request.expectedEditorVersion,
      authorization: request.authorization,
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      payload: {
        outputPath: outputFilePath,
        outputFormat: request.outputFormat,
        ...(request.scenes !== undefined ? { scenes: request.scenes } : {}),
        development,
        allowDebugging: request.allowDebugging ?? false,
        allowOverwrite: request.allowOverwrite ?? false
      }
    });

    if (unityOp.status !== "PASS") {
      return await finish({
        status: unityOp.status,
        executed: unityOp.executed,
        exitCode: unityOp.exitCode,
        terminationKind: unityOp.terminationKind,
        errorCode: unityOp.errorCode ?? "ANDROID_BUILD_FAILED",
        summary: unityOp.summary,
        unityEditorVersion: unityOp.builderResult?.unityVersion ?? detectedVersion,
        toolchain,
        preBuildCompileOutcome,
        unityOperation: unityOp,
        artifact: null,
        errorSlice: unityOp.diagnostics?.formattedPayload ?? null
      });
    }

    // 4. Strictly validate generated output artifact: must exist, be regular file, non-zero size, and fresh.
    if (!existsSync(outputFilePath)) {
      return await finish({
        status: "FAIL",
        executed: true,
        exitCode: unityOp.exitCode,
        terminationKind: unityOp.terminationKind,
        errorCode: "ANDROID_ARTIFACT_MISSING",
        summary: `Unity FactoryBuilder.BuildAndroid exited 0, but expected artifact is missing on disk: "${outputFilePath}".`,
        unityEditorVersion: unityOp.builderResult?.unityVersion ?? detectedVersion,
        toolchain,
        preBuildCompileOutcome,
        unityOperation: unityOp,
        artifact: null,
        errorSlice: null
      });
    }

    const stats = statSync(outputFilePath);
    if (!stats.isFile() || stats.size <= 0) {
      return await finish({
        status: "FAIL",
        executed: true,
        exitCode: unityOp.exitCode,
        terminationKind: unityOp.terminationKind,
        errorCode: "ANDROID_ARTIFACT_INVALID",
        summary: `Generated Android artifact "${outputFilePath}" is empty or not a regular file (size=${stats.size}).`,
        unityEditorVersion: unityOp.builderResult?.unityVersion ?? detectedVersion,
        toolchain,
        preBuildCompileOutcome,
        unityOperation: unityOp,
        artifact: null,
        errorSlice: null
      });
    }

    // Reject stale pre-existing artifact (allow 2s filesystem timestamp granularity tolerance).
    if (stats.mtimeMs + 2_000 < buildStartMs) {
      return await finish({
        status: "FAIL",
        executed: true,
        exitCode: unityOp.exitCode,
        terminationKind: unityOp.terminationKind,
        errorCode: "ANDROID_ARTIFACT_STALE",
        summary: `Artifact at "${outputFilePath}" predates the current build invocation (mtime=${stats.mtime.toISOString()}, buildStart=${new Date(buildStartMs).toISOString()}); refusing stale artifact.`,
        unityEditorVersion: unityOp.builderResult?.unityVersion ?? detectedVersion,
        toolchain,
        preBuildCompileOutcome,
        unityOperation: unityOp,
        artifact: null,
        errorSlice: null
      });
    }

    const sha256 = await computeFileSha256(outputFilePath);
    const artifact: AndroidBuildArtifactInfo = {
      format: request.outputFormat,
      filePath: outputFilePath,
      fileName: basename(outputFilePath),
      byteLength: stats.size,
      sha256,
      modifiedAtUtc: stats.mtime.toISOString()
    };

    const buildAndSigningSummaryLabel = development
      ? "development build, Unity debug-signed"
      : "non-development release candidate, Unity debug-signed (requires controlled re-signing for production)";
    return await finish({
      status: "PASS",
      executed: true,
      exitCode: unityOp.exitCode,
      terminationKind: unityOp.terminationKind,
      errorCode: null,
      summary: `Built internal Android ${request.outputFormat.toUpperCase()} "${artifact.fileName}" (${artifact.byteLength} bytes, sha256=${artifact.sha256.slice(0, 12)}..., ${buildAndSigningSummaryLabel}; pending Human Review).`,
      unityEditorVersion: unityOp.builderResult?.unityVersion ?? detectedVersion,
      toolchain,
      preBuildCompileOutcome,
      unityOperation: unityOp,
      artifact,
      errorSlice: null
    });
  }
}
