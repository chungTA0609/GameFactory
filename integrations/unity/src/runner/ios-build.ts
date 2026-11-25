import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ProcessTerminationKind } from "@game-factory/contracts";
import type { UnityCliAdapter } from "./adapter.js";
import { computeFileSha256, type ToolchainComponentStatus } from "./android-build.js";
import { inspectInstalledUnityModules } from "./environment.js";
import { DefaultUnityProcessRunner } from "./process-runner.js";
import type {
  UnityCommandProcessRunner,
  UnityExecutionAuthorization,
  UnityOperationExecutionResult
} from "./types.js";

export type IosBuildStatus =
  | "PASS"
  | "FAIL"
  | "BLOCKED"
  | "NOT_VERIFIED"
  | "DEFERRED_PLATFORM_UNAVAILABLE";

export type IosExportMethod = "development" | "ad-hoc" | "enterprise" | "app-store";

export interface IosProvisioningConfig {
  readonly bundleIdentifier: string;
  readonly teamId?: string;
  readonly exportMethod: IosExportMethod;
  readonly signingStyle: "manual" | "automatic";
  readonly signingIdentity?: string;
  readonly provisioningProfileName?: string;
  readonly provisioningProfilePath?: string;
  readonly exportOptionsPlistPath?: string;
}

export interface IosToolchainComponentCheck {
  readonly component:
    | "macos_runner"
    | "unity_editor_macos"
    | "unity_ios_module"
    | "xcode"
    | "xcode_cli_tools"
    | "signing_identity"
    | "provisioning_profile"
    | "export_options_plist";
  readonly status: ToolchainComponentStatus | "DEFERRED";
  readonly resolvedPath: string | null;
  readonly versionInfo: string | null;
  readonly detail: string;
}

export interface IosToolchainReport {
  readonly overallStatus: "AVAILABLE" | "BLOCKED" | "NOT_VERIFIED" | "DEFERRED_PLATFORM_UNAVAILABLE";
  readonly hostPlatform: string;
  readonly checkedAtUtc: string;
  readonly components: readonly IosToolchainComponentCheck[];
  readonly reasons: readonly string[];
}

export interface InspectIosToolchainInput {
  readonly platform?: string;
  readonly unityExecutablePath?: string;
  readonly provisioning?: IosProvisioningConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly processRunner?: UnityCommandProcessRunner;
}

/**
 * Narrow release-approval port compatible with `@game-factory/core` `evaluateReleaseSigningGate`
 * so `integrations/unity` enforces the exact same human release signing gate as Android
 * without circular package imports.
 */
export interface IosReleaseSigningGatePort {
  verifyReleaseSigningAuthorized(input: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly specRevisionId: string;
    readonly specRevision: string;
    readonly snapshotHash: string;
    readonly releaseChannel: string;
    readonly archivePath: string;
  }): Promise<{ readonly allowed: boolean; readonly errorCode: string | null; readonly reason: string }>;
}

export interface IosBuildArtifactInfo {
  readonly format: "ipa";
  readonly filePath: string;
  readonly fileName: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly modifiedAtUtc: string;
}

export interface IosBuildMetadataPort {
  recordIosBuild(result: IosBuildResult): Promise<void>;
}

export interface OptionalIosBuildRequest {
  readonly worktreePath: string;
  readonly unityProjectPath?: string;
  readonly unityExecutablePath?: string;
  readonly expectedEditorVersion?: string;
  readonly authorization: Extract<UnityExecutionAuthorization, { readonly mode: "authorized_task" }>;
  readonly xcodeExportDirectory: string;
  readonly archiveOutputPath: string;
  readonly ipaOutputDirectory: string;
  readonly releaseChannel: string;
  readonly provisioning: IosProvisioningConfig;
  readonly releaseSigningGate: IosReleaseSigningGatePort;
  readonly scenes?: readonly string[];
  readonly development?: boolean;
  readonly allowOverwrite?: boolean;
  readonly timeoutMs?: number;
  readonly platformOverride?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Verified 40-hex Git commit SHA threaded through iosMetadataPort (P4-DEC-006 Option A). */
  readonly gitCommitSha?: string | null;
  readonly metadataPort?: IosBuildMetadataPort;
}

export interface IosBuildResult {
  readonly status: IosBuildStatus;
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
  /** Authoritative verified 40-hex Git commit SHA for Android/iOS provenance parity (P4-DEC-006 A). */
  readonly gitCommitSha: string | null;
  /** Resolved build configuration ("development" | "release_candidate"). */
  readonly buildConfiguration: "development" | "release_candidate";
  readonly targetPlatform: "ios";
  readonly optionalPipeline: true;
  readonly blocksAndroidMvp: false;
  readonly signingStatus: "unsigned" | "production_signed";
  /** Publishing to App Store Connect ALWAYS requires separate explicit approval. */
  readonly published: false;
  readonly publishAuthorizationRequired: true;
  readonly humanReviewCompleted: false;
  readonly toolchain: IosToolchainReport;
  readonly unityExportOperation: UnityOperationExecutionResult | null;
  readonly archivePath: string | null;
  readonly ipaArtifact: IosBuildArtifactInfo | null;
  readonly startedAtUtc: string;
  readonly finishedAtUtc: string;
  readonly durationMs: number;
}

function firstLine(text: string): string | null {
  const line = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? null;
}

/**
 * Inspects optional macOS/iOS IPA build prerequisites (FCT-P2-05).
 * On non-macOS hosts (e.g. Windows/Linux), cleanly returns `DEFERRED_PLATFORM_UNAVAILABLE`
 * without ever failing or blocking the Android MVP pipeline.
 */
export async function inspectIosToolchain(
  input: InspectIosToolchainInput = {}
): Promise<IosToolchainReport> {
  const hostPlatform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const runner = input.processRunner ?? new DefaultUnityProcessRunner();
  const components: IosToolchainComponentCheck[] = [];
  const reasons: string[] = [];

  if (hostPlatform !== "darwin") {
    const reason = `Host platform is "${hostPlatform}", not macOS ("darwin"); iOS Xcode archive and IPA signing require a macOS runner. Android MVP is unaffected.`;
    components.push({
      component: "macos_runner",
      status: "DEFERRED",
      resolvedPath: null,
      versionInfo: hostPlatform,
      detail: reason
    });
    return {
      overallStatus: "DEFERRED_PLATFORM_UNAVAILABLE",
      hostPlatform,
      checkedAtUtc: new Date().toISOString(),
      components,
      reasons: [reason]
    };
  }

  components.push({
    component: "macos_runner",
    status: "AVAILABLE",
    resolvedPath: null,
    versionInfo: "darwin",
    detail: "macOS runner detected."
  });

  const unityExe = input.unityExecutablePath ?? env["UNITY_EXECUTABLE_PATH"];
  const hasUnity = unityExe !== undefined && unityExe.trim().length > 0 && existsSync(unityExe.trim());
  components.push({
    component: "unity_editor_macos",
    status: hasUnity ? "NOT_VERIFIED" : "MISSING",
    resolvedPath: hasUnity ? resolve(unityExe!.trim()) : null,
    versionInfo: null,
    detail: hasUnity
      ? "macOS Unity Editor executable located on disk (batchmode verification still required)."
      : "Unity Editor for macOS executable is missing or not configured."
  });
  if (!hasUnity) {
    reasons.push("Unity Editor for macOS is not installed or UNITY_EXECUTABLE_PATH is unset.");
  }

  const iosModuleStatus = inspectInstalledUnityModules(
    hasUnity ? unityExe!.trim() : null,
    ["ios"],
    hostPlatform
  )[0];
  const iosModulePath =
    iosModuleStatus !== undefined && iosModuleStatus.state === "installed_unverified_by_editor"
      ? iosModuleStatus.evidencePath
      : null;
  components.push({
    component: "unity_ios_module",
    status: iosModulePath !== null ? "NOT_VERIFIED" : "MISSING",
    resolvedPath: iosModulePath,
    versionInfo: null,
    detail:
      iosModulePath !== null
        ? iosModuleStatus!.detail
        : iosModuleStatus?.detail ?? "Unity iOS Build Support module not found beside Unity Editor."
  });
  if (iosModulePath === null) {
    reasons.push("Unity iOS Build Support module is missing.");
  }

  const xcodeProbe = await runner.run("xcodebuild", ["-version"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  const xcodeOk = xcodeProbe.executed && xcodeProbe.exitCode === 0;
  components.push({
    component: "xcode",
    status: xcodeOk ? "AVAILABLE" : "MISSING",
    resolvedPath: xcodeOk ? "xcodebuild" : null,
    versionInfo: xcodeOk ? firstLine(xcodeProbe.stdout) : null,
    detail: xcodeOk
      ? `Xcode verified (${firstLine(xcodeProbe.stdout) ?? "xcodebuild exited 0"}).`
      : `Xcode unavailable (${xcodeProbe.spawnError ?? `exit ${String(xcodeProbe.exitCode)}`}).`
  });
  if (!xcodeOk) {
    reasons.push("Xcode (xcodebuild) is not installed or unavailable.");
  }

  const cltProbe = await runner.run("xcode-select", ["-p"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  const cltOk = cltProbe.executed && cltProbe.exitCode === 0;
  components.push({
    component: "xcode_cli_tools",
    status: cltOk ? "AVAILABLE" : "MISSING",
    resolvedPath: cltOk ? firstLine(cltProbe.stdout) : null,
    versionInfo: null,
    detail: cltOk
      ? `Xcode command-line tools configured (${firstLine(cltProbe.stdout)}).`
      : "Xcode command-line tools not selected (run xcode-select --install)."
  });
  if (!cltOk) {
    reasons.push("Xcode command-line tools are missing.");
  }

  const identProbe = await runner.run("security", ["find-identity", "-v", "-p", "codesigning"], {
    cwd: process.cwd(),
    timeoutMs: 10_000
  });
  const hasIdent =
    identProbe.executed &&
    identProbe.exitCode === 0 &&
    !/0 valid identities found/i.test(identProbe.stdout);
  components.push({
    component: "signing_identity",
    status: hasIdent ? "AVAILABLE" : "MISSING",
    resolvedPath: null,
    versionInfo: null,
    detail: hasIdent
      ? "Apple code-signing identity detected in macOS keychain (exact identity matched during export)."
      : "No valid Apple code-signing identity detected in macOS keychain."
  });
  if (!hasIdent) {
    reasons.push("Apple code-signing identity is missing from macOS keychain.");
  }

  const profilePath = input.provisioning?.provisioningProfilePath ?? env["FACTORY_IOS_PROVISIONING_PROFILE_PATH"];
  const profileOk = profilePath !== undefined && profilePath.trim().length > 0 && existsSync(profilePath.trim());
  components.push({
    component: "provisioning_profile",
    status: profileOk ? "AVAILABLE" : "MISSING",
    resolvedPath: profileOk ? resolve(profilePath!.trim()) : null,
    versionInfo: input.provisioning?.provisioningProfileName ?? null,
    detail: profileOk
      ? `Provisioning profile located at "${resolve(profilePath!.trim())}".`
      : "Provisioning profile path is missing or unset."
  });
  if (!profileOk) {
    reasons.push("Apple provisioning profile is missing.");
  }

  const plistPath = input.provisioning?.exportOptionsPlistPath;
  const plistOk = plistPath !== undefined && plistPath.trim().length > 0 && existsSync(plistPath.trim());
  components.push({
    component: "export_options_plist",
    status: plistOk ? "AVAILABLE" : "MISSING",
    resolvedPath: plistOk ? resolve(plistPath!.trim()) : null,
    versionInfo: input.provisioning?.exportMethod ?? null,
    detail: plistOk
      ? `ExportOptions.plist located at "${resolve(plistPath!.trim())}".`
      : "ExportOptions.plist is missing or not configured."
  });
  if (!plistOk) {
    reasons.push("ExportOptions.plist is missing.");
  }

  return {
    overallStatus: reasons.length > 0 ? "DEFERRED_PLATFORM_UNAVAILABLE" : "AVAILABLE",
    hostPlatform,
    checkedAtUtc: new Date().toISOString(),
    components,
    reasons
  };
}

/**
 * Optional macOS/iOS IPA Build Pipeline (FCT-P2-05).
 *
 * - Conditional: cleanly returns `DEFERRED_PLATFORM_UNAVAILABLE` when macOS/Xcode/provisioning is missing.
 * - Never blocks Android MVP.
 * - Applies the exact same human release signing gate (`IosReleaseSigningGatePort`) before signed IPA export.
 * - Never auto-uploads to App Store Connect (`published: false`, `publishAuthorizationRequired: true`).
 */
export class IosBuildPipeline {
  readonly #unityAdapter: UnityCliAdapter;
  readonly #processRunner: UnityCommandProcessRunner;

  public constructor(deps: {
    readonly unityAdapter: UnityCliAdapter;
    readonly processRunner?: UnityCommandProcessRunner;
  }) {
    this.#unityAdapter = deps.unityAdapter;
    this.#processRunner = deps.processRunner ?? new DefaultUnityProcessRunner();
  }

  public async buildOptionalIosIpa(request: OptionalIosBuildRequest): Promise<IosBuildResult> {
    const startedMs = Date.now();
    const startedAtUtc = new Date(startedMs).toISOString();

    const finish = async (partial: {
      readonly status: IosBuildStatus;
      readonly executed: boolean;
      readonly exitCode: number | null;
      readonly terminationKind: ProcessTerminationKind | null;
      readonly errorCode: string | null;
      readonly summary: string;
      readonly signingStatus: "unsigned" | "production_signed";
      readonly toolchain: IosToolchainReport;
      readonly unityExportOperation: UnityOperationExecutionResult | null;
      readonly archivePath: string | null;
      readonly ipaArtifact: IosBuildArtifactInfo | null;
    }): Promise<IosBuildResult> => {
      const finishedMs = Date.now();
      const result: IosBuildResult = {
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
        gitCommitSha: request.gitCommitSha ?? null,
        buildConfiguration: request.development === false ? "release_candidate" : "development",
        targetPlatform: "ios",
        optionalPipeline: true,
        blocksAndroidMvp: false,
        signingStatus: partial.signingStatus,
        published: false,
        publishAuthorizationRequired: true,
        humanReviewCompleted: false,
        toolchain: partial.toolchain,
        unityExportOperation: partial.unityExportOperation,
        archivePath: partial.archivePath,
        ipaArtifact: partial.ipaArtifact,
        startedAtUtc,
        finishedAtUtc: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startedMs)
      };

      if (request.metadataPort !== undefined) {
        await request.metadataPort.recordIosBuild(result);
      }
      return result;
    };

    // 1. Platform & macOS/Xcode/provisioning inspection (returns DEFERRED_PLATFORM_UNAVAILABLE off macOS).
    const toolchain = await inspectIosToolchain({
      ...(request.platformOverride !== undefined ? { platform: request.platformOverride } : {}),
      ...(request.unityExecutablePath !== undefined
        ? { unityExecutablePath: request.unityExecutablePath }
        : {}),
      provisioning: request.provisioning,
      ...(request.env !== undefined ? { env: request.env } : {}),
      processRunner: this.#processRunner
    });

    if (toolchain.overallStatus === "DEFERRED_PLATFORM_UNAVAILABLE") {
      return await finish({
        status: "DEFERRED_PLATFORM_UNAVAILABLE",
        executed: false,
        exitCode: null,
        terminationKind: null,
        errorCode: "IOS_PLATFORM_UNAVAILABLE",
        summary: `Optional iOS IPA pipeline deferred: ${toolchain.reasons.join(" | ")}`,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: null,
        archivePath: null,
        ipaArtifact: null
      });
    }

    // 2. Unity iOS Xcode Project Export (reuses P1-03 UnityCliAdapter spec/lease/worktree guards).
    const exportDir = resolve(request.xcodeExportDirectory);
    const unityExport = await this.#unityAdapter.exportIos({
      worktreePath: request.worktreePath,
      unityProjectPath: request.unityProjectPath,
      unityExecutablePath: request.unityExecutablePath,
      expectedEditorVersion: request.expectedEditorVersion,
      authorization: request.authorization,
      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
      payload: {
        outputDirectory: exportDir,
        ...(request.scenes !== undefined ? { scenes: request.scenes } : {}),
        development: request.development ?? true,
        allowOverwrite: request.allowOverwrite ?? false
      }
    });

    if (unityExport.status !== "PASS") {
      return await finish({
        status: unityExport.status,
        executed: unityExport.executed,
        exitCode: unityExport.exitCode,
        terminationKind: unityExport.terminationKind,
        errorCode: unityExport.errorCode ?? "IOS_UNITY_EXPORT_FAILED",
        summary: unityExport.summary,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: unityExport,
        archivePath: null,
        ipaArtifact: null
      });
    }

    // 3. Xcode Archive (unsigned prior to explicit Human Release Signing Gate).
    const archivePath = resolve(request.archiveOutputPath);
    const xcodeProjPath = resolve(exportDir, "Unity-iPhone.xcodeproj");
    const archiveProc = await this.#processRunner.run(
      "xcodebuild",
      [
        "archive",
        "-project",
        xcodeProjPath,
        "-scheme",
        "Unity-iPhone",
        "-configuration",
        request.development === false ? "Release" : "Debug",
        "-destination",
        "generic/platform=iOS",
        "-archivePath",
        archivePath,
        "CODE_SIGNING_ALLOWED=NO"
      ],
      {
        cwd: exportDir,
        timeoutMs: request.timeoutMs ?? 15 * 60 * 1000,
        ...(request.authorization.abortSignal !== undefined
          ? { abortSignal: request.authorization.abortSignal }
          : {})
      }
    );

    if (!archiveProc.executed || archiveProc.exitCode !== 0 || !existsSync(archivePath)) {
      return await finish({
        status: archiveProc.executed ? "FAIL" : "BLOCKED",
        executed: archiveProc.executed,
        exitCode: archiveProc.exitCode,
        terminationKind: archiveProc.terminationKind ?? null,
        errorCode: "IOS_XCODE_ARCHIVE_FAILED",
        summary: `xcodebuild archive failed (exit=${String(archiveProc.exitCode)}): ${archiveProc.spawnError ?? archiveProc.stderr.slice(0, 500)}`,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: unityExport,
        archivePath: null,
        ipaArtifact: null
      });
    }

    // 4. Mandatory Human Release Signing Gate (identical boundary to Android FCT-P2-03).
    const gate = await request.releaseSigningGate.verifyReleaseSigningAuthorized({
      projectId: request.authorization.projectId,
      featureRecordId: request.authorization.featureRecordId,
      specRevisionId: request.authorization.specRevisionId,
      specRevision: request.authorization.specRevision,
      snapshotHash: request.authorization.expectedSnapshotHash,
      releaseChannel: request.releaseChannel,
      archivePath
    });

    if (!gate.allowed) {
      return await finish({
        status: "BLOCKED",
        executed: true,
        exitCode: 0,
        terminationKind: "succeeded",
        errorCode: gate.errorCode ?? "REL_APPROVAL_MISSING",
        summary: `Xcode archive created at "${archivePath}", but signed IPA export is BLOCKED by Human Release Gate: ${gate.reason}`,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: unityExport,
        archivePath,
        ipaArtifact: null
      });
    }

    // 5. Authorized Signed IPA Export via xcodebuild -exportArchive (NEVER auto-uploads to App Store Connect).
    const ipaOutDir = resolve(request.ipaOutputDirectory);
    mkdirSync(ipaOutDir, { recursive: true });
    const exportPlist = resolve(request.provisioning.exportOptionsPlistPath!);

    const exportProc = await this.#processRunner.run(
      "xcodebuild",
      [
        "-exportArchive",
        "-archivePath",
        archivePath,
        "-exportPath",
        ipaOutDir,
        "-exportOptionsPlist",
        exportPlist
      ],
      {
        cwd: ipaOutDir,
        timeoutMs: request.timeoutMs ?? 10 * 60 * 1000,
        ...(request.authorization.abortSignal !== undefined
          ? { abortSignal: request.authorization.abortSignal }
          : {})
      }
    );

    if (!exportProc.executed || exportProc.exitCode !== 0) {
      return await finish({
        status: "FAIL",
        executed: exportProc.executed,
        exitCode: exportProc.exitCode,
        terminationKind: exportProc.terminationKind ?? null,
        errorCode: "IOS_IPA_EXPORT_FAILED",
        summary: `xcodebuild -exportArchive failed (exit=${String(exportProc.exitCode)}): ${exportProc.stderr.slice(0, 500)}`,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: unityExport,
        archivePath,
        ipaArtifact: null
      });
    }

    const ipaName = readdirSync(ipaOutDir).find((f) => f.toLowerCase().endsWith(".ipa"));
    if (ipaName === undefined) {
      return await finish({
        status: "FAIL",
        executed: true,
        exitCode: 0,
        terminationKind: "succeeded",
        errorCode: "IOS_IPA_MISSING",
        summary: `xcodebuild -exportArchive exited 0, but no .ipa artifact was found in "${ipaOutDir}".`,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: unityExport,
        archivePath,
        ipaArtifact: null
      });
    }

    const ipaPath = resolve(ipaOutDir, ipaName);
    const stats = statSync(ipaPath);
    if (!stats.isFile() || stats.size <= 0) {
      return await finish({
        status: "FAIL",
        executed: true,
        exitCode: 0,
        terminationKind: "succeeded",
        errorCode: "IOS_IPA_INVALID",
        summary: `Exported IPA "${ipaPath}" is empty or invalid.`,
        signingStatus: "unsigned",
        toolchain,
        unityExportOperation: unityExport,
        archivePath,
        ipaArtifact: null
      });
    }

    const sha256 = await computeFileSha256(ipaPath);
    const ipaArtifact: IosBuildArtifactInfo = {
      format: "ipa",
      filePath: ipaPath,
      fileName: basename(ipaPath),
      byteLength: stats.size,
      sha256,
      modifiedAtUtc: stats.mtime.toISOString()
    };

    return await finish({
      status: "PASS",
      executed: true,
      exitCode: 0,
      terminationKind: "succeeded",
      errorCode: null,
      summary: `Exported signed iOS IPA "${ipaArtifact.fileName}" (${ipaArtifact.byteLength} bytes, sha256=${ipaArtifact.sha256.slice(0, 12)}...); NOT published to App Store Connect (separate approval required).`,
      signingStatus: "production_signed",
      toolchain,
      unityExportOperation: unityExport,
      archivePath,
      ipaArtifact
    });
  }
}
