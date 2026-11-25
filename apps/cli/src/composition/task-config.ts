import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  AssetManifestDocument,
  BuildSceneJobInput,
  RuntimeTaskItem,
  TaskBuildProfile,
  TaskKind,
  UnityAndroidOutputFormat,
  UnitySceneObjectSpec
} from "@game-factory/contracts";
import {
  assertNoSymlinkInRootChain,
  assertRegularNonSymlinkFile,
  assertValidCommitSha,
  canonicalizePathSafely,
  createAuthoritativeInTxProvenanceValidator,
  createReleaseBaselineTier4bGuardHook,
  isCanonicalPathStrictlyInside,
  isProductionEligibleBuildConfiguration,
  ReleaseGateError,
  type FactoryRepositories,
  type LocalContentAddressedArtifactStore,
  type ProjectRecord
} from "@game-factory/core";
import type { IosBuildMetadataPort, IosBuildResult } from "@game-factory/integration-unity";

export type PerTaskConfigErrorCode =
  | "P4T10_INVALID_ASSET_IDS"
  | "P4T10_UNAUTHORIZED_ASSET_ID"
  | "P4T10_INVALID_SCENE_JOB_PATH"
  | "P4T10_SCENE_JOB_ESCAPE"
  | "P4T10_SCENE_JOB_MISSING"
  | "P4T10_INVALID_BUILD_PROFILE";

export class PerTaskConfigError extends Error {
  public readonly code: PerTaskConfigErrorCode;

  public constructor(code: PerTaskConfigErrorCode, message: string, cause?: unknown) {
    super(`[${code}] ${message}`, cause !== undefined ? { cause } : undefined);
    this.name = "PerTaskConfigError";
    this.code = code;
  }
}

const ASSET_ID_RE = /^[A-Z][A-Z0-9_-]{1,63}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const ALLOWED_BUILD_PROFILE_KEYS = new Set(["target", "output_format", "build_mode"]);
const FORBIDDEN_SCENE_JOB_SEGMENTS = new Set([
  ".git",
  "library",
  "temp",
  "obj",
  "logs",
  "usersettings",
  "projectsettings",
  "node_modules"
]);

function normalizePosixPath(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

function toRepoRelativeUnityPath(unityProjectRelativePath: string, targetPath: string): string {
  const normTarget = normalizePosixPath(targetPath);
  const normPrefix = normalizePosixPath(unityProjectRelativePath);
  if (normPrefix.length === 0) {
    return normTarget;
  }
  if (normTarget.toLowerCase().startsWith(`${normPrefix.toLowerCase()}/`)) {
    return normTarget;
  }
  return `${normPrefix}/${normTarget}`;
}

function globMatch(patternRaw: string, pathRaw: string): boolean {
  const pattern = normalizePosixPath(patternRaw).toLowerCase();
  const target = normalizePosixPath(pathRaw).toLowerCase();
  if (pattern.length === 0) {
    return false;
  }
  if (pattern === target) {
    return true;
  }
  if (!pattern.includes("*")) {
    return target.startsWith(`${pattern}/`);
  }
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(.+/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`, "i").test(target);
}

function isAssetTargetWithinTaskScope(
  repoRelPath: string,
  taskScope: readonly string[],
  unityProjectRelativePath: string
): boolean {
  if (taskScope.length === 0) {
    return false;
  }
  const normRepoRel = normalizePosixPath(repoRelPath);
  const normUnityPrefix = normalizePosixPath(unityProjectRelativePath);
  const unityRel =
    normUnityPrefix.length > 0 &&
    normRepoRel.toLowerCase().startsWith(`${normUnityPrefix.toLowerCase()}/`)
      ? normRepoRel.slice(normUnityPrefix.length + 1)
      : normRepoRel;

  return taskScope.some(
    (entry) => globMatch(entry, normRepoRel) || globMatch(entry, unityRel)
  );
}

export interface ResolvePerTaskAssetIdsOptions {
  readonly assetManifest?: AssetManifestDocument | null;
  readonly taskScope: readonly string[];
  readonly unityProjectRelativePath: string;
}

export interface ResolvedPerTaskAssetIds {
  readonly mode: "explicit_subset" | "legacy_scope_filter";
  readonly targetAssetIds: readonly string[] | undefined;
}

/**
 * Resolves and validates per-task `asset_ids -> targetAssetIds` (P4-T10 / P4-DEC-001 Option B).
 *
 * - Preserves legacy scope-based selection when `task.asset_ids` is absent (`undefined`).
 * - Rejects empty arrays, malformed IDs, duplicates, unknown manifest IDs, and any asset whose
 *   `target_path` falls outside the task's approved writable `taskScope` (never widens scope).
 * - Preserves deterministic ordering.
 */
export function resolvePerTaskAssetIds(
  taskDef: Pick<RuntimeTaskItem, "id" | "handler" | "asset_ids"> | undefined,
  options: ResolvePerTaskAssetIdsOptions
): ResolvedPerTaskAssetIds {
  const rawAssetIds = taskDef?.asset_ids;
  if (rawAssetIds === undefined) {
    return { mode: "legacy_scope_filter", targetAssetIds: undefined };
  }

  if (taskDef !== undefined && taskDef.handler !== "asset_script") {
    throw new PerTaskConfigError(
      "P4T10_INVALID_ASSET_IDS",
      `Task "${taskDef.id}" specifies asset_ids but has handler "${taskDef.handler}" (only "asset_script" supports asset_ids).`
    );
  }
  if (!Array.isArray(rawAssetIds) || rawAssetIds.length === 0) {
    throw new PerTaskConfigError(
      "P4T10_INVALID_ASSET_IDS",
      `Task "${taskDef?.id ?? "unknown"}" asset_ids must be a non-empty array when explicitly provided.`
    );
  }

  const seen = new Set<string>();
  const validatedIds: string[] = [];
  for (let i = 0; i < rawAssetIds.length; i += 1) {
    const raw = rawAssetIds[i];
    if (typeof raw !== "string" || !ASSET_ID_RE.test(raw)) {
      throw new PerTaskConfigError(
        "P4T10_INVALID_ASSET_IDS",
        `Task "${taskDef?.id ?? "unknown"}" asset_ids[${i}] (${JSON.stringify(raw)}) is not a valid approved asset ID.`
      );
    }
    if (seen.has(raw)) {
      throw new PerTaskConfigError(
        "P4T10_INVALID_ASSET_IDS",
        `Task "${taskDef?.id ?? "unknown"}" contains duplicate asset_id "${raw}".`
      );
    }
    seen.add(raw);
    validatedIds.push(raw);
  }

  if (options.assetManifest !== undefined && options.assetManifest !== null) {
    const byId = new Map(options.assetManifest.assets.map((item) => [item.id, item]));
    for (const id of validatedIds) {
      const manifestItem = byId.get(id);
      if (manifestItem === undefined) {
        throw new PerTaskConfigError(
          "P4T10_UNAUTHORIZED_ASSET_ID",
          `Task "${taskDef?.id ?? "unknown"}" requested unknown asset_id "${id}" not present in approved ASSET_MANIFEST.json.`
        );
      }
      const repoRel = toRepoRelativeUnityPath(
        options.unityProjectRelativePath,
        manifestItem.target_path
      );
      if (
        !isAssetTargetWithinTaskScope(
          repoRel,
          options.taskScope,
          options.unityProjectRelativePath
        )
      ) {
        throw new PerTaskConfigError(
          "P4T10_UNAUTHORIZED_ASSET_ID",
          `Task "${taskDef?.id ?? "unknown"}" requested asset_id "${id}" targeting "${repoRel}", which is outside approved task scope [${options.taskScope.join(", ")}].`
        );
      }
    }
  }

  return {
    mode: "explicit_subset",
    targetAssetIds: validatedIds
  };
}

/**
 * Parses and validates a Unity scene-build job JSON file (supports both hierarchical `objects[]`
 * and flat `nodes[]` FactoryBuilderJobDescriptor format).
 */
export function parseSceneBuildJobFile(filePath: string): BuildSceneJobInput {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    throw new PerTaskConfigError(
      "P4T10_SCENE_JOB_MISSING",
      `Scene build job file not found: "${resolved}".`
    );
  }
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(resolved, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Root JSON value must be an object.");
    }
    raw = parsed as Record<string, unknown>;
  } catch (err) {
    throw new PerTaskConfigError(
      "P4T10_INVALID_SCENE_JOB_PATH",
      `Invalid scene build job JSON in "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
      err
    );
  }

  const buildScene =
    typeof raw["buildScene"] === "object" && raw["buildScene"] !== null
      ? (raw["buildScene"] as Record<string, unknown>)
      : raw;

  const scenePath = typeof buildScene["scenePath"] === "string" ? buildScene["scenePath"].trim() : "";
  if (scenePath.length === 0) {
    throw new PerTaskConfigError(
      "P4T10_INVALID_SCENE_JOB_PATH",
      `Invalid scene build job file "${resolved}": "scenePath" must be a non-empty Unity project-relative .unity path.`
    );
  }
  const allowOverwrite = buildScene["allowOverwrite"] === true;
  const setupRaw = buildScene["setup"];
  let setup: "empty" | "default_camera_and_light";
  if (setupRaw === undefined) {
    setup = "empty";
  } else if (setupRaw === "empty" || setupRaw === "default_camera_and_light") {
    setup = setupRaw;
  } else {
    throw new PerTaskConfigError(
      "P4T10_INVALID_SCENE_JOB_PATH",
      `Invalid scene build job file "${resolved}": unsupported "setup" value ${JSON.stringify(setupRaw)}; expected "empty" or "default_camera_and_light".`
    );
  }

  if (Array.isArray(buildScene["objects"])) {
    return {
      scenePath,
      allowOverwrite,
      setup,
      objects: buildScene["objects"] as readonly UnitySceneObjectSpec[]
    };
  }

  const rawNodes = Array.isArray(buildScene["nodes"])
    ? (buildScene["nodes"] as Record<string, unknown>[])
    : [];

  const childIndicesByParent = new Map<number, number[]>();
  const rootIndices: number[] = [];
  for (let i = 0; i < rawNodes.length; i += 1) {
    const parentIndex =
      typeof rawNodes[i]?.["parentIndex"] === "number" ? (rawNodes[i]!["parentIndex"] as number) : -1;
    if (parentIndex >= 0 && parentIndex < rawNodes.length) {
      const list = childIndicesByParent.get(parentIndex) ?? [];
      list.push(i);
      childIndicesByParent.set(parentIndex, list);
    } else {
      rootIndices.push(i);
    }
  }

  const buildSpec = (index: number): UnitySceneObjectSpec => {
    const n = rawNodes[index]!;
    const transform: Record<string, unknown> = {};
    if (n["hasPosition"] === true && typeof n["position"] === "object" && n["position"] !== null) {
      transform["position"] = n["position"];
    }
    if (
      n["hasRotationEuler"] === true &&
      typeof n["rotationEuler"] === "object" &&
      n["rotationEuler"] !== null
    ) {
      transform["rotationEuler"] = n["rotationEuler"];
    }
    if (n["hasScale"] === true && typeof n["scale"] === "object" && n["scale"] !== null) {
      transform["scale"] = n["scale"];
    }

    const childIndices = childIndicesByParent.get(index) ?? [];
    const children = childIndices.map(buildSpec);

    return {
      name: String(n["name"] ?? ""),
      active: typeof n["active"] === "boolean" ? n["active"] : true,
      ...(typeof n["tag"] === "string" && n["tag"].trim().length > 0 ? { tag: n["tag"] } : {}),
      ...(typeof n["primitiveType"] === "string" && n["primitiveType"].trim().length > 0
        ? { primitiveType: n["primitiveType"] as NonNullable<UnitySceneObjectSpec["primitiveType"]> }
        : {}),
      ...(Object.keys(transform).length > 0
        ? { transform: transform as NonNullable<UnitySceneObjectSpec["transform"]> }
        : {}),
      ...(Array.isArray(n["components"])
        ? { components: n["components"] as NonNullable<UnitySceneObjectSpec["components"]> }
        : {}),
      ...(Array.isArray(n["scriptComponents"])
        ? {
            scriptComponents: n["scriptComponents"] as NonNullable<
              UnitySceneObjectSpec["scriptComponents"]
            >
          }
        : {}),
      ...(children.length > 0 ? { children } : {})
    };
  };

  return {
    scenePath,
    allowOverwrite,
    setup,
    objects: rootIndices.map(buildSpec)
  };
}

export interface ResolveWorktreeSceneJobInput {
  readonly worktreePath: string;
  readonly taskKey: string;
  readonly taskKind: TaskKind;
  readonly taskSceneJobPath: string | undefined;
  readonly fallbackCliSceneBuildJobPath?: string | undefined;
  readonly unityProjectRelativePath?: string;
}

export interface ResolvedWorktreeSceneJob {
  readonly source: "task_scene_job_path" | "legacy_cli_option";
  readonly canonicalFilePath: string;
  readonly payload: BuildSceneJobInput;
}

/**
 * Resolves and validates per-task `scene_job_path` strictly inside the isolated task worktree
 * (P4-T10):
 * - Rejects `..` traversal, absolute paths, Windows drive letters / UNC / backslashes / colons,
 *   symlink/junction escapes, ADR-08 forbidden extensions (`.unity`/`.prefab`/`.meta`), non-`.json`
 *   files, forbidden directories (`.git`, `Library`, `ProjectSettings`, etc.), and missing or
 *   malformed scene-job JSON files BEFORE Unity is ever invoked.
 * - Never touches the primary repository checkout.
 * - Preserves legacy `fallbackCliSceneBuildJobPath` when per-task `scene_job_path` is absent.
 */
export function resolveWorktreeConfinedSceneJob(
  input: ResolveWorktreeSceneJobInput
): ResolvedWorktreeSceneJob | undefined {
  if (input.taskSceneJobPath === undefined) {
    if (input.fallbackCliSceneBuildJobPath === undefined) {
      return undefined;
    }
    const resolvedFallback = resolve(input.fallbackCliSceneBuildJobPath);
    const payload = parseSceneBuildJobFile(resolvedFallback);
    return {
      source: "legacy_cli_option",
      canonicalFilePath: resolvedFallback,
      payload
    };
  }

  if (input.taskKind !== "code_scene") {
    throw new PerTaskConfigError(
      "P4T10_INVALID_SCENE_JOB_PATH",
      `Task "${input.taskKey}" specifies scene_job_path but has kind "${input.taskKind}" (only "code_scene" tasks may specify scene_job_path).`
    );
  }

  const raw = input.taskSceneJobPath;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new PerTaskConfigError(
      "P4T10_INVALID_SCENE_JOB_PATH",
      `Task "${input.taskKey}" scene_job_path must be a non-empty worktree-relative .json path.`
    );
  }
  if (raw !== raw.trim() || CONTROL_CHAR_RE.test(raw)) {
    throw new PerTaskConfigError(
      "P4T10_SCENE_JOB_ESCAPE",
      `Task "${input.taskKey}" scene_job_path ${JSON.stringify(raw)} contains leading/trailing whitespace or control characters.`
    );
  }
  if (
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    raw.startsWith("//") ||
    raw.startsWith("\\\\") ||
    WINDOWS_DRIVE_RE.test(raw) ||
    raw.includes(":") ||
    raw.includes("\\")
  ) {
    throw new PerTaskConfigError(
      "P4T10_SCENE_JOB_ESCAPE",
      `Task "${input.taskKey}" scene_job_path ${JSON.stringify(raw)} must be a worktree-relative POSIX path (absolute paths, drive letters, UNC paths, and backslashes are forbidden).`
    );
  }

  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("..")) {
      throw new PerTaskConfigError(
        "P4T10_SCENE_JOB_ESCAPE",
        `Task "${input.taskKey}" scene_job_path ${JSON.stringify(raw)} contains empty or traversal segment "${seg}".`
      );
    }
    if (FORBIDDEN_SCENE_JOB_SEGMENTS.has(seg.toLowerCase())) {
      throw new PerTaskConfigError(
        "P4T10_SCENE_JOB_ESCAPE",
        `Task "${input.taskKey}" scene_job_path ${JSON.stringify(raw)} targets forbidden segment "${seg}".`
      );
    }
  }

  const leaf = segments[segments.length - 1]!.toLowerCase();
  if (
    !leaf.endsWith(".json") ||
    leaf.startsWith(".") ||
    leaf.endsWith(".unity") ||
    leaf.endsWith(".prefab") ||
    leaf.endsWith(".meta")
  ) {
    throw new PerTaskConfigError(
      "P4T10_INVALID_SCENE_JOB_PATH",
      `Task "${input.taskKey}" scene_job_path ${JSON.stringify(raw)} must reference a concrete .json scene-job file.`
    );
  }

  const canonicalWorktreeRoot = canonicalizePathSafely(
    input.worktreePath,
    `Isolated worktree root for task "${input.taskKey}"`
  );

  // Support either repo-relative path directly inside worktree or Unity-project-relative path
  // (e.g. "Assets/Editor/Jobs/scene.json" when Unity project lives under a subdirectory like "unity").
  const directCandidate = resolve(canonicalWorktreeRoot, segments.join("/"));
  const unityPrefix = normalizePosixPath(input.unityProjectRelativePath ?? "");
  const unityPrefixedCandidate =
    unityPrefix.length > 0 && !segments[0]!.toLowerCase().startsWith(unityPrefix.toLowerCase())
      ? resolve(canonicalWorktreeRoot, unityPrefix, segments.join("/"))
      : null;

  const chosenCandidate =
    existsSync(directCandidate) || unityPrefixedCandidate === null
      ? directCandidate
      : existsSync(unityPrefixedCandidate)
        ? unityPrefixedCandidate
        : directCandidate;

  try {
    assertNoSymlinkInRootChain(canonicalWorktreeRoot, chosenCandidate);
    assertRegularNonSymlinkFile(
      chosenCandidate,
      `Per-task scene_job_path "${raw}" for task "${input.taskKey}"`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code: PerTaskConfigErrorCode = msg.toLowerCase().includes("not found")
      ? "P4T10_SCENE_JOB_MISSING"
      : "P4T10_SCENE_JOB_ESCAPE";
    throw new PerTaskConfigError(code, msg, err);
  }

  const canonicalFilePath = canonicalizePathSafely(
    chosenCandidate,
    `Per-task scene_job_path "${raw}"`
  );
  if (!isCanonicalPathStrictlyInside(canonicalWorktreeRoot, canonicalFilePath)) {
    throw new PerTaskConfigError(
      "P4T10_SCENE_JOB_ESCAPE",
      `Task "${input.taskKey}" scene_job_path "${raw}" resolved to "${canonicalFilePath}", escaping isolated worktree root "${canonicalWorktreeRoot}".`
    );
  }

  const payload = parseSceneBuildJobFile(canonicalFilePath);
  return {
    source: "task_scene_job_path",
    canonicalFilePath,
    payload
  };
}

export interface ResolvedTaskBuildProfile {
  readonly source: "task_build_profile" | "legacy_cli_default";
  readonly target: "android" | "ios";
  readonly outputFormat: "apk" | "aab" | "ipa";
  readonly buildMode: "development" | "release_candidate";
  readonly developmentBuild: boolean;
  readonly buildConfiguration: "development" | "release_candidate";
}

/**
 * Resolves and validates per-task `build_profile` for `ci_build` tasks (P4-T10 / P4-DEC-001 B).
 *
 * - Rejects unknown keys, unknown targets/formats/modes, and mismatched target/format pairs
 *   (e.g., `android + ipa` or `ios + apk`).
 * - Preserves `REL_DEVELOPMENT_BUILD_FORBIDDEN` distinction (`development` vs `release_candidate`).
 * - Preserves legacy CLI fallback defaults when `taskBuildProfile` is absent (`undefined`).
 */
export function resolvePerTaskBuildProfile(params: {
  readonly taskKey: string;
  readonly taskBuildProfile: TaskBuildProfile | Record<string, unknown> | undefined;
  readonly fallbackAndroidOutputFormat?: UnityAndroidOutputFormat;
  readonly fallbackAndroidBuildMode?: "development" | "release_unsigned" | "release_candidate";
}): ResolvedTaskBuildProfile {
  if (params.taskBuildProfile === undefined) {
    const outputFormat: UnityAndroidOutputFormat = params.fallbackAndroidOutputFormat ?? "apk";
    const fallbackMode = params.fallbackAndroidBuildMode ?? "development";
    const developmentBuild = fallbackMode === "development";
    return {
      source: "legacy_cli_default",
      target: "android",
      outputFormat,
      buildMode: developmentBuild ? "development" : "release_candidate",
      developmentBuild,
      buildConfiguration: developmentBuild ? "development" : "release_candidate"
    };
  }

  if (
    typeof params.taskBuildProfile !== "object" ||
    params.taskBuildProfile === null ||
    Array.isArray(params.taskBuildProfile)
  ) {
    throw new PerTaskConfigError(
      "P4T10_INVALID_BUILD_PROFILE",
      `Task "${params.taskKey}" build_profile must be a plain object.`
    );
  }

  const raw = params.taskBuildProfile as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BUILD_PROFILE_KEYS.has(key)) {
      throw new PerTaskConfigError(
        "P4T10_INVALID_BUILD_PROFILE",
        `Task "${params.taskKey}" build_profile contains unauthorized key "${key}".`
      );
    }
  }

  const target = raw["target"];
  const outputFormat = raw["output_format"];
  const buildMode = raw["build_mode"];

  if (target !== "android" && target !== "ios") {
    throw new PerTaskConfigError(
      "P4T10_INVALID_BUILD_PROFILE",
      `Task "${params.taskKey}" build_profile.target must be "android" or "ios" (received ${JSON.stringify(target)}).`
    );
  }
  if (buildMode !== "development" && buildMode !== "release_candidate") {
    throw new PerTaskConfigError(
      "P4T10_INVALID_BUILD_PROFILE",
      `Task "${params.taskKey}" build_profile.build_mode must be "development" or "release_candidate" (received ${JSON.stringify(buildMode)}).`
    );
  }

  if (target === "android") {
    if (outputFormat !== "apk" && outputFormat !== "aab") {
      throw new PerTaskConfigError(
        "P4T10_INVALID_BUILD_PROFILE",
        `Task "${params.taskKey}" Android build_profile.output_format must be "apk" or "aab" (received ${JSON.stringify(outputFormat)}).`
      );
    }
    return {
      source: "task_build_profile",
      target: "android",
      outputFormat,
      buildMode,
      developmentBuild: buildMode === "development",
      buildConfiguration: buildMode
    };
  }

  if (outputFormat !== "ipa") {
    throw new PerTaskConfigError(
      "P4T10_INVALID_BUILD_PROFILE",
      `Task "${params.taskKey}" iOS build_profile.output_format must be "ipa" (received ${JSON.stringify(outputFormat)}).`
    );
  }

  return {
    source: "task_build_profile",
    target: "ios",
    outputFormat: "ipa",
    buildMode,
    developmentBuild: buildMode === "development",
    buildConfiguration: buildMode
  };
}

export interface CreateIosBuildMetadataPortDeps {
  readonly project: Pick<ProjectRecord, "id" | "projectKey">;
  readonly repos: FactoryRepositories;
  readonly artifactStore: LocalContentAddressedArtifactStore | null;
  /** Optional expected verified baseline ID for A2 provenance binding on iOS PASS promotions. */
  readonly resolveExpectedBaselineId?: (specRevisionId: string) => Promise<string | null>;
}

/**
 * Approved `P4-DEC-006 Option A` iOS Build Metadata Port with strict 40-hex `gitCommitSha`
 * provenance parity matching Android (`P3H-002` + `P4-T09`):
 * - Always validates any provided `gitCommitSha` as a strict 40-character hexadecimal Git SHA.
 * - Threads verified 40-hex `gitCommitSha` into BOTH `build_records` and `product_artifacts`.
 * - Refuses to promote a `PASS` iOS `.ipa` artifact without verified 40-hex `gitCommitSha`,
 *   non-development `buildConfiguration` (`REL_DEVELOPMENT_BUILD_FORBIDDEN`), active spec revision,
 *   non-quarantined A2 baseline (`tier4bLockHook`), and in-transaction rework-contamination checks.
 * - Preserves `DEFERRED_PLATFORM_UNAVAILABLE` on Windows (records audit `build_records` row with
 *   the verified `gitCommitSha`, never promotes an `.ipa` or fabricates PASS).
 */
export function createIosBuildMetadataPortWithProvenance(
  deps: CreateIosBuildMetadataPortDeps
): IosBuildMetadataPort {
  const { project, repos, artifactStore } = deps;

  return {
    async recordIosBuild(record: IosBuildResult): Promise<void> {
      const normalizedCommitSha =
        record.gitCommitSha !== undefined && record.gitCommitSha !== null
          ? assertValidCommitSha(record.gitCommitSha, "ios_build_git_commit_sha")
          : null;

      const buildConfiguration =
        record.buildConfiguration ??
        (record.status === "PASS" && record.ipaArtifact !== null
          ? "release_candidate"
          : "development");
      const outputFormat = record.ipaArtifact !== null ? "ipa" : "xcode_project";
      const unityVersion = record.unityExportOperation?.builderResult?.unityVersion ?? null;

      if (record.status === "PASS" && record.ipaArtifact !== null) {
        if (normalizedCommitSha === null) {
          throw new ReleaseGateError(
            "REL_SOURCE_IDENTITY_MISMATCH",
            `Refused iOS IPA artifact promotion for task "${record.taskKey}": verified 40-hex gitCommitSha is mandatory (P4-DEC-006 Option A).`
          );
        }
        if (!isProductionEligibleBuildConfiguration(buildConfiguration)) {
          throw new ReleaseGateError(
            "REL_DEVELOPMENT_BUILD_FORBIDDEN",
            `Refused iOS IPA artifact promotion for task "${record.taskKey}": development build configuration "${buildConfiguration}" cannot be promoted as a signed release IPA.`
          );
        }

        const feature = await repos.projects.getFeatureById(record.featureRecordId);
        const featureSlug = feature?.featureId ?? record.featureRecordId;
        let storageBackend: "local_fs" | "object_storage" = "local_fs";
        let storageRef = record.ipaArtifact.filePath;
        let fileName = record.ipaArtifact.fileName;
        let byteLength = record.ipaArtifact.byteLength;
        let sha256 = record.ipaArtifact.sha256;

        if (artifactStore !== null) {
          const stored = await artifactStore.storeArtifactFile({
            projectKey: project.projectKey,
            featureId: featureSlug,
            artifactType: "ipa",
            sourceFilePath: record.ipaArtifact.filePath,
            preferredFileName: record.ipaArtifact.fileName,
            expectedSha256: record.ipaArtifact.sha256
          });
          storageBackend = stored.storageBackend;
          storageRef = stored.storageRef;
          fileName = stored.fileName;
          byteLength = stored.byteLength;
          sha256 = stored.sha256;
        }

        const expectedBaselineId =
          deps.resolveExpectedBaselineId !== undefined
            ? await deps.resolveExpectedBaselineId(record.specRevisionId)
            : null;

        const tier4bLockHook =
          repos.sourceBaselines !== undefined
            ? createReleaseBaselineTier4bGuardHook({
                sourceBaselines: repos.sourceBaselines,
                ...(expectedBaselineId !== null ? { expectedBaselineId } : {})
              })
            : undefined;
        const provenanceValidator =
          repos.sourceBaselines !== undefined
            ? createAuthoritativeInTxProvenanceValidator({
                sourceBaselines: repos.sourceBaselines,
                projectId: record.projectId,
                featureRecordId: record.featureRecordId,
                specRevisionId: record.specRevisionId,
                ...(expectedBaselineId !== null ? { expectedBaselineId } : {}),
                artifactTaskId: record.taskId,
                artifactAttemptId: record.attemptId,
                artifactGitCommitSha: normalizedCommitSha,
                requireNoContaminatedRevisionTasks: false
              })
            : undefined;

        await repos.artifactsRelease.recordVerifiedBuildAndArtifact({
          requireActiveSpecRevision: true,
          ...(tier4bLockHook !== undefined ? { tier4bLockHook } : {}),
          ...(provenanceValidator !== undefined ? { provenanceValidator } : {}),
          build: {
            projectId: record.projectId,
            featureRecordId: record.featureRecordId,
            specRevisionId: record.specRevisionId,
            specRevision: record.specRevision,
            snapshotHash: record.snapshotHash,
            taskId: record.taskId,
            attemptId: record.attemptId,
            gitCommitSha: normalizedCommitSha,
            buildTarget: "ios",
            outputFormat: "ipa",
            unityVersion,
            buildConfiguration,
            buildStatus: "PASS",
            signingStatus: record.signingStatus,
            summary: record.summary,
            errorSlice: null,
            durationMs: record.durationMs,
            createdBy: "factory-cli-ios-pipeline"
          },
          artifact: {
            projectId: record.projectId,
            featureRecordId: record.featureRecordId,
            specRevisionId: record.specRevisionId,
            specRevision: record.specRevision,
            snapshotHash: record.snapshotHash,
            taskId: record.taskId,
            attemptId: record.attemptId,
            gitCommitSha: normalizedCommitSha,
            artifactType: "ipa",
            storageBackend,
            storageRef,
            fileName,
            byteLength,
            sha256,
            buildTarget: "ios",
            unityVersion,
            buildConfiguration,
            signingStatus: record.signingStatus,
            metadata: {
              sourcePath: record.ipaArtifact.filePath,
              archivePath: record.archivePath,
              ...(expectedBaselineId !== null ? { baselineId: expectedBaselineId } : {})
            },
            createdBy: "factory-cli-ios-pipeline"
          }
        });
        return;
      }

      // Non-PASS / DEFERRED_PLATFORM_UNAVAILABLE iOS builds record audit build_records with
      // verified 40-hex gitCommitSha (never registering product_artifacts or fabricating PASS).
      await repos.artifactsRelease.recordBuild({
        projectId: record.projectId,
        featureRecordId: record.featureRecordId,
        specRevisionId: record.specRevisionId,
        specRevision: record.specRevision,
        snapshotHash: record.snapshotHash,
        taskId: record.taskId,
        attemptId: record.attemptId,
        gitCommitSha: normalizedCommitSha,
        buildTarget: "ios",
        outputFormat,
        unityVersion,
        buildConfiguration,
        buildStatus: record.status,
        signingStatus: record.signingStatus,
        summary: record.summary,
        errorSlice: null,
        durationMs: record.durationMs,
        createdBy: "factory-cli-ios-pipeline"
      });
    }
  };
}
