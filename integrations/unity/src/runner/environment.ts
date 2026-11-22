import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  UnityBuildTarget,
  UnityBuildTargetModuleStatus,
  UnityProjectMetadata,
  UnityProjectVersionInfo
} from "@game-factory/contracts";
import type { UnityRunnerErrorCode } from "./errors.js";
import type {
  UnityEditorDiscoveryOptions,
  UnityEditorInstallationInfo,
  UnityEnvironmentReport,
  UnityVersionVerificationState
} from "./types.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const UNITY_VERSION_PATTERN = /^\d{4}\.\d+\.\d+[a-z]\d+$/i;
const UNITY_PATH_VERSION_PATTERN = /[\\/](?:Editor[\\/])?(\d{4}\.\d+\.\d+[a-z]\d+)[\\/]/i;

function normalizeFsCompare(absPath: string): string {
  const resolved = resolve(absPath);
  if (process.platform === "win32") {
    return resolved.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  }
  return resolved.replace(/\/+$/, "");
}

function isAbsoluteOrDrivePath(raw: string): boolean {
  return (
    isAbsolute(raw) ||
    WINDOWS_DRIVE_PATTERN.test(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("\\")
  );
}

function isWithinOrEqualDirectory(canonicalRoot: string, candidateCanonical: string): boolean {
  const rel = relative(canonicalRoot, candidateCanonical);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface SafeRelativeInspection {
  readonly safe: boolean;
  readonly exists: boolean;
  readonly leafKind: "file" | "directory" | "other" | "missing";
  readonly canonicalPath: string | null;
  readonly reason?: string;
}

/**
 * Inspects a normalized relative path inside a canonical root directory,
 * walking every segment with `lstatSync` to reject symlinks, NTFS junctions,
 * and canonical escape attempts (M-01 / M-05 parity).
 */
export function inspectRelativePathInCanonicalRoot(
  canonicalRoot: string,
  relativePosixPath: string
): SafeRelativeInspection {
  const normalized = relativePosixPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  if (normalized.length === 0 || normalized === ".") {
    return {
      safe: true,
      exists: true,
      leafKind: "directory",
      canonicalPath: canonicalRoot
    };
  }

  if (CONTROL_CHAR_PATTERN.test(normalized)) {
    return {
      safe: false,
      exists: false,
      leafKind: "missing",
      canonicalPath: null,
      reason: `Path "${relativePosixPath}" contains forbidden control characters.`
    };
  }

  const segments = normalized.split("/");
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.length === 0 || seg === "." || seg === "..") {
      return {
        safe: false,
        exists: false,
        leafKind: "missing",
        canonicalPath: null,
        reason: `Path "${relativePosixPath}" contains forbidden segment "${seg}".`
      };
    }

    cursor = resolve(cursor, seg);
    if (!existsSync(cursor)) {
      return {
        safe: true,
        exists: false,
        leafKind: "missing",
        canonicalPath: null
      };
    }

    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "lstat failed";
      return {
        safe: false,
        exists: false,
        leafKind: "missing",
        canonicalPath: null,
        reason: `Unable to inspect path segment "${cursor}": ${detail}`
      };
    }

    if (st.isSymbolicLink()) {
      return {
        safe: false,
        exists: true,
        leafKind: "other",
        canonicalPath: null,
        reason: `Symbolic link or NTFS junction refused at "${cursor}".`
      };
    }

    let realCursor: string;
    try {
      realCursor = realpathSync.native(cursor);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "realpath failed";
      return {
        safe: false,
        exists: true,
        leafKind: "other",
        canonicalPath: null,
        reason: `Failed to resolve canonical path for "${cursor}": ${detail}`
      };
    }

    if (!isWithinOrEqualDirectory(canonicalRoot, realCursor)) {
      return {
        safe: false,
        exists: true,
        leafKind: "other",
        canonicalPath: null,
        reason: `Canonical path "${realCursor}" escapes root "${canonicalRoot}".`
      };
    }

    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return {
        safe: false,
        exists: true,
        leafKind: "other",
        canonicalPath: null,
        reason: `Intermediate path "${cursor}" is not a directory.`
      };
    }

    if (isLast) {
      return {
        safe: true,
        exists: true,
        leafKind: st.isFile() ? "file" : st.isDirectory() ? "directory" : "other",
        canonicalPath: realCursor
      };
    }
  }

  return {
    safe: false,
    exists: false,
    leafKind: "missing",
    canonicalPath: null,
    reason: `Unexpected path resolution fallthrough for "${relativePosixPath}".`
  };
}

export function parseUnityProjectVersionTxt(raw: string):
  | { readonly ok: true; readonly info: UnityProjectVersionInfo }
  | { readonly ok: false; readonly reason: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let editorVersion: string | null = null;
  let editorVersionWithRevision: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("m_EditorVersion:")) {
      editorVersion = trimmed.slice("m_EditorVersion:".length).trim();
    } else if (trimmed.startsWith("m_EditorVersionWithRevision:")) {
      editorVersionWithRevision = trimmed.slice("m_EditorVersionWithRevision:".length).trim();
    }
  }

  if (editorVersion === null || editorVersion.length === 0) {
    return {
      ok: false,
      reason: "ProjectSettings/ProjectVersion.txt is missing a non-empty m_EditorVersion entry."
    };
  }

  if (!UNITY_VERSION_PATTERN.test(editorVersion)) {
    return {
      ok: false,
      reason: `ProjectSettings/ProjectVersion.txt contains unrecognized m_EditorVersion "${editorVersion}" (expected Unity version such as 2022.3.45f1 or 6000.0.23f1).`
    };
  }

  return {
    ok: true,
    info: {
      editorVersion,
      editorVersionWithRevision:
        editorVersionWithRevision && editorVersionWithRevision.length > 0
          ? editorVersionWithRevision
          : null,
      rawText: normalized
    }
  };
}

export function resolveAndValidateUnityProject(input: {
  readonly worktreePath: string;
  readonly unityProjectPath?: string | undefined;
}):
  | { readonly ok: true; readonly metadata: UnityProjectMetadata }
  | { readonly ok: false; readonly code: UnityRunnerErrorCode; readonly reason: string } {
  if (input.worktreePath.trim().length === 0 || CONTROL_CHAR_PATTERN.test(input.worktreePath)) {
    return {
      ok: false,
      code: "UNITY_PROJECT_INVALID",
      reason: "Worktree path must be a non-empty path without control characters."
    };
  }

  const resolvedWorktree = resolve(input.worktreePath);
  if (!existsSync(resolvedWorktree)) {
    return {
      ok: false,
      code: "UNITY_PROJECT_INVALID",
      reason: `Worktree directory does not exist: "${resolvedWorktree}".`
    };
  }

  let canonicalWorktreeRoot: string;
  try {
    const st = lstatSync(resolvedWorktree);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        ok: false,
        code: "UNITY_PROJECT_ESCAPE",
        reason: `Worktree root "${resolvedWorktree}" must be a real non-symlink directory.`
      };
    }
    canonicalWorktreeRoot = realpathSync.native(resolvedWorktree);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "worktree inspection failed";
    return {
      ok: false,
      code: "UNITY_PROJECT_INVALID",
      reason: `Failed to canonicalize worktree root "${resolvedWorktree}": ${detail}`
    };
  }

  const rawUnityPath = (input.unityProjectPath ?? "").trim();
  let projectRelativePath = "";
  let canonicalProjectRoot = canonicalWorktreeRoot;

  if (rawUnityPath.length > 0 && rawUnityPath !== ".") {
    if (CONTROL_CHAR_PATTERN.test(rawUnityPath)) {
      return {
        ok: false,
        code: "UNITY_PROJECT_INVALID",
        reason: "Configured unityProjectPath contains forbidden control characters."
      };
    }

    let candidateRel: string;
    if (isAbsoluteOrDrivePath(rawUnityPath)) {
      const resolvedUnity = resolve(rawUnityPath);
      if (
        normalizeFsCompare(resolvedUnity) === normalizeFsCompare(canonicalWorktreeRoot) ||
        normalizeFsCompare(resolvedUnity) === normalizeFsCompare(resolvedWorktree)
      ) {
        candidateRel = "";
      } else {
        const relFromCanonical = relative(canonicalWorktreeRoot, resolvedUnity);
        const relFromLexical = relative(resolvedWorktree, resolvedUnity);
        if (!relFromCanonical.startsWith("..") && !isAbsolute(relFromCanonical)) {
          candidateRel = relFromCanonical;
        } else if (!relFromLexical.startsWith("..") && !isAbsolute(relFromLexical)) {
          candidateRel = relFromLexical;
        } else {
          return {
            ok: false,
            code: "UNITY_PROJECT_ESCAPE",
            reason: `Unity project path "${rawUnityPath}" escapes authorized worktree "${canonicalWorktreeRoot}".`
          };
        }
      }
    } else {
      candidateRel = rawUnityPath;
    }

    const normalizedRel = candidateRel
      .replaceAll("\\", "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");

    if (normalizedRel.length > 0 && normalizedRel !== ".") {
      const projInspection = inspectRelativePathInCanonicalRoot(canonicalWorktreeRoot, normalizedRel);
      if (!projInspection.safe) {
        return {
          ok: false,
          code: "UNITY_PROJECT_ESCAPE",
          reason: projInspection.reason ?? `Invalid Unity project subdirectory "${normalizedRel}".`
        };
      }
      if (!projInspection.exists || projInspection.leafKind !== "directory" || projInspection.canonicalPath === null) {
        return {
          ok: false,
          code: "UNITY_PROJECT_INVALID",
          reason: `Unity project subdirectory "${normalizedRel}" does not exist as a regular directory inside worktree "${canonicalWorktreeRoot}".`
        };
      }
      projectRelativePath = normalizedRel;
      canonicalProjectRoot = projInspection.canonicalPath;
    }
  }

  const assetsCheck = inspectRelativePathInCanonicalRoot(canonicalProjectRoot, "Assets");
  if (!assetsCheck.safe || !assetsCheck.exists || assetsCheck.leafKind !== "directory" || assetsCheck.canonicalPath === null) {
    return {
      ok: false,
      code: "UNITY_PROJECT_INVALID",
      reason:
        assetsCheck.reason ??
        `Unity project "${canonicalProjectRoot}" is missing a valid regular Assets/ directory.`
    };
  }

  const settingsCheck = inspectRelativePathInCanonicalRoot(canonicalProjectRoot, "ProjectSettings");
  if (!settingsCheck.safe || !settingsCheck.exists || settingsCheck.leafKind !== "directory" || settingsCheck.canonicalPath === null) {
    return {
      ok: false,
      code: "UNITY_PROJECT_INVALID",
      reason:
        settingsCheck.reason ??
        `Unity project "${canonicalProjectRoot}" is missing a valid regular ProjectSettings/ directory.`
    };
  }

  const versionFileCheck = inspectRelativePathInCanonicalRoot(
    canonicalProjectRoot,
    "ProjectSettings/ProjectVersion.txt"
  );
  if (
    !versionFileCheck.safe ||
    !versionFileCheck.exists ||
    versionFileCheck.leafKind !== "file" ||
    versionFileCheck.canonicalPath === null
  ) {
    return {
      ok: false,
      code: "UNITY_PROJECT_VERSION_MISSING",
      reason:
        versionFileCheck.reason ??
        `Unity project "${canonicalProjectRoot}" is missing a valid regular ProjectSettings/ProjectVersion.txt.`
    };
  }

  let versionRaw: string;
  try {
    versionRaw = readFileSync(versionFileCheck.canonicalPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "read failed";
    return {
      ok: false,
      code: "UNITY_PROJECT_VERSION_INVALID",
      reason: `Failed to read ProjectSettings/ProjectVersion.txt: ${detail}`
    };
  }

  const parsedVersion = parseUnityProjectVersionTxt(versionRaw);
  if (!parsedVersion.ok) {
    return {
      ok: false,
      code: "UNITY_PROJECT_VERSION_INVALID",
      reason: parsedVersion.reason
    };
  }

  const libraryCheck = inspectRelativePathInCanonicalRoot(canonicalProjectRoot, "Library");
  const builderScriptCheck = inspectRelativePathInCanonicalRoot(
    canonicalProjectRoot,
    "Assets/Editor/FactoryBuilder.cs"
  );

  return {
    ok: true,
    metadata: {
      canonicalWorktreeRoot,
      canonicalProjectRoot,
      projectRelativePath,
      assetsDirectory: assetsCheck.canonicalPath,
      projectSettingsDirectory: settingsCheck.canonicalPath,
      projectVersionFile: versionFileCheck.canonicalPath,
      libraryDirectory: resolve(canonicalProjectRoot, "Library"),
      libraryExists: libraryCheck.safe && libraryCheck.exists && libraryCheck.leafKind === "directory",
      factoryBuilderScriptPath: resolve(canonicalProjectRoot, "Assets/Editor/FactoryBuilder.cs"),
      factoryBuilderScriptPresent:
        builderScriptCheck.safe &&
        builderScriptCheck.exists &&
        builderScriptCheck.leafKind === "file",
      projectVersion: parsedVersion.info
    }
  };
}

export function parseUnityEditorVersionFromPath(executablePath: string): string | null {
  const match = UNITY_PATH_VERSION_PATTERN.exec(executablePath);
  return match?.[1] ?? null;
}

export function compareUnityEditorVersions(
  expected: string,
  actual: string
): { readonly compatible: boolean; readonly exactMatch: boolean; readonly reason: string } {
  const exp = expected.trim();
  const act = actual.trim();
  if (exp.length === 0 || act.length === 0) {
    return {
      compatible: false,
      exactMatch: false,
      reason: "Unity Editor version comparison requires non-empty expected and actual versions."
    };
  }
  if (exp.toLowerCase() === act.toLowerCase()) {
    return {
      compatible: true,
      exactMatch: true,
      reason: `Unity Editor version "${act}" matches expected version "${exp}".`
    };
  }
  return {
    compatible: false,
    exactMatch: false,
    reason: `Unity Editor version mismatch: expected "${exp}", found "${act}". Silent Unity project upgrade or downgrade is forbidden.`
  };
}

function inspectExecutableCandidate(
  executablePath: string,
  source: UnityEditorInstallationInfo["source"]
): UnityEditorInstallationInfo {
  const resolved = resolve(executablePath);
  let exists = false;
  let isRegularFile = false;
  try {
    const st = lstatSync(resolved);
    exists = true;
    isRegularFile = st.isFile() && !st.isSymbolicLink();
  } catch {
    exists = false;
    isRegularFile = false;
  }
  return {
    executablePath: resolved,
    source,
    exists,
    isRegularFile,
    versionHintFromPath: parseUnityEditorVersionFromPath(resolved)
  };
}

export function discoverUnityEditors(
  options: UnityEditorDiscoveryOptions = {}
): readonly UnityEditorInstallationInfo[] {
  const env = options.env ?? {};
  const found: UnityEditorInstallationInfo[] = [];
  const seen = new Set<string>();

  const pushCandidate = (
    rawPath: string | undefined,
    source: UnityEditorInstallationInfo["source"]
  ): void => {
    if (rawPath === undefined) {
      return;
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
      return;
    }
    const resolved = resolve(trimmed);
    const key = normalizeFsCompare(resolved);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    found.push(inspectExecutableCandidate(resolved, source));
  };

  pushCandidate(options.configuredExecutablePath, "configured");
  pushCandidate(env["UNITY_EXECUTABLE_PATH"], "env");

  if (options.allowStandardDiscovery === true) {
    const hubRoots: string[] = [...(options.customHubRoots ?? [])];
    if (process.platform === "win32") {
      const programFiles = env["ProgramFiles"] ?? "C:\\Program Files";
      hubRoots.push(join(programFiles, "Unity", "Hub", "Editor"));
      if (env["LOCALAPPDATA"]) {
        hubRoots.push(join(env["LOCALAPPDATA"], "Unity", "Editors"));
      }
    } else if (process.platform === "darwin") {
      hubRoots.push("/Applications/Unity/Hub/Editor");
    } else {
      const home = env["HOME"];
      if (home) {
        hubRoots.push(join(home, "Unity", "Hub", "Editor"));
      }
    }

    for (const hubRoot of hubRoots) {
      if (!existsSync(hubRoot)) {
        continue;
      }
      let entries: string[];
      try {
        entries = readdirSync(hubRoot).sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }
      for (const versionDir of entries) {
        const candidate =
          process.platform === "win32"
            ? join(hubRoot, versionDir, "Editor", "Unity.exe")
            : process.platform === "darwin"
              ? join(hubRoot, versionDir, "Unity.app", "Contents", "MacOS", "Unity")
              : join(hubRoot, versionDir, "Editor", "Unity");
        if (existsSync(candidate)) {
          pushCandidate(candidate, "unity_hub_discovery");
        }
      }
    }
  }

  return found;
}

/**
 * Conservatively checks local Unity Editor installation directories for build target
 * PlaybackEngines (e.g. AndroidPlayer). Disk presence is NEVER upgraded to
 * `verified_by_editor_api`; real Unity Editor API verification (`BuildPipeline.IsBuildTargetSupported`)
 * via `FactoryBuilder.VerifyEnvironment` is required for full verification.
 */
export function inspectInstalledUnityModules(
  executablePath: string | null,
  targets: readonly UnityBuildTarget[],
  platformOverride?: NodeJS.Platform
): readonly UnityBuildTargetModuleStatus[] {
  const uniqueTargets = [...new Set(targets)];
  if (executablePath === null || executablePath.trim().length === 0 || !existsSync(executablePath)) {
    return uniqueTargets.map((target) => ({
      target,
      state: "not_verified",
      evidencePath: null,
      detail: `Unity executable is unavailable; ${target} build support cannot be inspected.`
    }));
  }

  const effectivePlatform = platformOverride ?? process.platform;
  const editorDir = dirname(resolve(executablePath));
  const playbackBaseCandidates =
    effectivePlatform === "darwin"
      ? [
          resolve(editorDir, "..", "..", "..", "PlaybackEngines"),
          resolve(editorDir, "..", "PlaybackEngines")
        ]
      : [resolve(editorDir, "Data", "PlaybackEngines")];

  const existingPlaybackBase = playbackBaseCandidates.find((dir) => existsSync(dir)) ?? null;
  if (existingPlaybackBase === null) {
    return uniqueTargets.map((target) => ({
      target,
      state: "not_verified",
      evidencePath: null,
      detail: `Unity PlaybackEngines directory was not found adjacent to "${editorDir}"; run FactoryBuilder.VerifyEnvironment for authoritative BuildPipeline.IsBuildTargetSupported status.`
    }));
  }

  return uniqueTargets.map((target) => {
    const folderName = target === "android" ? "AndroidPlayer" : "iOSSupport";
    const modulePath = resolve(existingPlaybackBase, folderName);
    if (existsSync(modulePath)) {
      return {
        target,
        state: "installed_unverified_by_editor",
        evidencePath: modulePath,
        detail: `Found ${folderName} installation directory at "${modulePath}". Run FactoryBuilder.VerifyEnvironment to verify BuildPipeline.IsBuildTargetSupported inside Unity Editor.`
      };
    }
    return {
      target,
      state: "unavailable",
      evidencePath: null,
      detail: `${folderName} module directory was not found under "${existingPlaybackBase}". Install the Unity ${target} build support module matching the project's Unity version.`
    };
  });
}

export function inspectUnityEnvironment(input: {
  readonly worktreePath: string;
  readonly unityProjectPath?: string | undefined;
  readonly unityExecutablePath?: string | undefined;
  readonly expectedEditorVersion?: string | undefined;
  readonly requestedBuildTargets?: readonly UnityBuildTarget[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowStandardDiscovery?: boolean;
}): UnityEnvironmentReport {
  const blockers: string[] = [];
  const warnings: string[] = [];
  let primaryErrorCode: UnityRunnerErrorCode | null = null;

  const setPrimaryError = (code: UnityRunnerErrorCode): void => {
    if (primaryErrorCode === null) {
      primaryErrorCode = code;
    }
  };

  const projectResult = resolveAndValidateUnityProject({
    worktreePath: input.worktreePath,
    unityProjectPath: input.unityProjectPath
  });

  const projectMetadata = projectResult.ok ? projectResult.metadata : null;
  if (!projectResult.ok) {
    setPrimaryError(projectResult.code);
    blockers.push(projectResult.reason);
  } else if (!projectResult.metadata.factoryBuilderScriptPresent) {
    warnings.push(
      `Assets/Editor/FactoryBuilder.cs not found in Unity project "${projectResult.metadata.canonicalProjectRoot}"; -executeMethod FactoryBuilder.* operations require this Editor script.`
    );
  }

  const discoveredEditors = discoverUnityEditors({
    configuredExecutablePath: input.unityExecutablePath,
    ...(input.env !== undefined ? { env: input.env } : {}),
    allowStandardDiscovery: input.allowStandardDiscovery === true
  });

  // Explicit configured path (or UNITY_EXECUTABLE_PATH env) is authoritative; never silently
  // pick an unrelated Unity Hub installation without caller configuration.
  const explicitCandidate =
    discoveredEditors.find((e) => e.source === "configured") ??
    discoveredEditors.find((e) => e.source === "env") ??
    null;

  let executableAvailable = false;
  let executablePath: string | null = null;
  let executableSource: UnityEnvironmentReport["executableSource"] = null;
  let detectedEditorVersionHint: string | null = null;

  if (explicitCandidate === null) {
    setPrimaryError("UNITY_EXECUTABLE_NOT_CONFIGURED");
    blockers.push(
      "Unity executable path is not configured (set unity.executablePath or UNITY_EXECUTABLE_PATH)."
    );
  } else {
    executablePath = explicitCandidate.executablePath;
    executableSource = explicitCandidate.source;
    detectedEditorVersionHint = explicitCandidate.versionHintFromPath;

    if (!explicitCandidate.exists) {
      setPrimaryError("UNITY_EXECUTABLE_NOT_FOUND");
      blockers.push(
        `Configured Unity executable does not exist at "${explicitCandidate.executablePath}".`
      );
    } else if (!explicitCandidate.isRegularFile) {
      setPrimaryError("UNITY_EXECUTABLE_INVALID");
      blockers.push(
        `Configured Unity executable "${explicitCandidate.executablePath}" is not a regular non-symlink file.`
      );
    } else {
      executableAvailable = true;
    }
  }

  const expectedEditorVersion =
    input.expectedEditorVersion?.trim() ||
    projectMetadata?.projectVersion.editorVersion ||
    null;

  let versionVerification: UnityVersionVerificationState = "not_verified";
  let versionDetail =
    "Unity Editor version cannot be verified statically without executable path hint or real Unity Editor execution.";

  if (
    input.expectedEditorVersion !== undefined &&
    input.expectedEditorVersion.trim().length > 0 &&
    projectMetadata !== null
  ) {
    const configVsProject = compareUnityEditorVersions(
      input.expectedEditorVersion.trim(),
      projectMetadata.projectVersion.editorVersion
    );
    if (!configVsProject.compatible) {
      setPrimaryError("UNITY_VERSION_MISMATCH");
      versionVerification = "mismatch";
      versionDetail = `Configured unity.editorVersion ("${input.expectedEditorVersion.trim()}") does not match ProjectSettings/ProjectVersion.txt ("${projectMetadata.projectVersion.editorVersion}").`;
      blockers.push(versionDetail);
    }
  }

  if (versionVerification !== "mismatch" && expectedEditorVersion !== null && detectedEditorVersionHint !== null) {
    const pathCheck = compareUnityEditorVersions(expectedEditorVersion, detectedEditorVersionHint);
    if (pathCheck.compatible) {
      versionVerification = "path_hint_matches";
      versionDetail = `Unity executable path hint ("${detectedEditorVersionHint}") matches expected version "${expectedEditorVersion}". Run FactoryBuilder.VerifyEnvironment to verify Application.unityVersion at runtime.`;
    } else {
      setPrimaryError("UNITY_VERSION_MISMATCH");
      versionVerification = "mismatch";
      versionDetail = pathCheck.reason;
      blockers.push(pathCheck.reason);
    }
  } else if (versionVerification !== "mismatch" && expectedEditorVersion !== null) {
    warnings.push(
      `Expected Unity version "${expectedEditorVersion}" could not be inferred from executable path "${executablePath ?? "unset"}"; runtime verification via FactoryBuilder.VerifyEnvironment is required.`
    );
  }

  const buildTargetModules = inspectInstalledUnityModules(
    executableAvailable ? executablePath : null,
    input.requestedBuildTargets ?? ["android"]
  );

  // Static inspection NEVER returns PASS because real Unity batchmode execution has not run yet.
  const overallStatus = blockers.length > 0 ? "BLOCKED" : "NOT_VERIFIED";

  return {
    overallStatus,
    executableAvailable,
    executablePath,
    executableSource,
    projectValid: projectMetadata !== null,
    projectMetadata,
    expectedEditorVersion,
    detectedEditorVersionHint,
    versionVerification,
    versionDetail,
    launchVerified: false,
    builderScriptPresent: projectMetadata?.factoryBuilderScriptPresent ?? false,
    buildTargetModules,
    discoveredEditors,
    blockers,
    warnings,
    errorCode: primaryErrorCode
  };
}
