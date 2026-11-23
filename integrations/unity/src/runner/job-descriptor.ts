import {
  UNITY_ANDROID_OUTPUT_FORMATS,
  UNITY_AUDIO_LOAD_TYPES,
  UNITY_BUILD_TARGETS,
  UNITY_BUILDER_JOB_SCHEMA_VERSION,
  UNITY_BUILDER_OPERATIONS,
  UNITY_BUILDER_RESULT_SCHEMA_VERSION,
  UNITY_BUILTIN_COMPONENT_TYPES,
  UNITY_IMPORTERS,
  UNITY_PRIMITIVE_TYPES,
  UNITY_TEXTURE_COMPRESSIONS,
  UNITY_TEXTURE_FILTER_MODES,
  UNITY_TEXTURE_TYPES,
  type BuildAndroidJobInput,
  type BuildPrefabsJobInput,
  type BuildSceneJobInput,
  type ExportIosJobInput,
  type FactoryBuilderBuildTargetReport,
  type FactoryBuilderJobDescriptor,
  type FactoryBuilderOutputAction,
  type FactoryBuilderOutputArtifact,
  type FactoryBuilderResultPayload,
  type ImportAssetsJobInput,
  type SerializedBuildPrefabItem,
  type SerializedUnityAssetImportSetting,
  type SerializedUnitySceneNode,
  type SerializedUnityScriptComponent,
  type UnityBuildTarget,
  type UnityBuilderOperation,
  type UnityBuiltinComponentType,
  type UnityPrimitiveType,
  type UnitySceneObjectSpec,
  type UnityTextureCompressionName,
  type UnityVector3Spec,
  type VerifyEnvironmentJobInput
} from "@game-factory/contracts";
import { inspectRelativePathInCanonicalRoot } from "./environment.js";
import { UnityRunnerError } from "./errors.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const CSHARP_TYPE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const MAX_SCENE_OBJECT_DEPTH = 16;
const MAX_SCENE_NODES_PER_BUILD = 256;
const MAX_ASSETS_PER_IMPORT_JOB = 256;
const MAX_PREFABS_PER_JOB = 64;

const FORBIDDEN_PATH_SEGMENTS = new Set([
  ".git",
  "library",
  "temp",
  "obj",
  "logs",
  "usersettings",
  "projectsettings",
  "node_modules"
]);

const VALID_ACTIONS = new Set<FactoryBuilderOutputAction>([
  "imported",
  "created",
  "updated",
  "verified",
  "built"
]);

function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates and normalizes a Unity-project-relative `Assets/...` file path.
 * Rejects traversal (`..`), absolute/drive paths, control chars, forbidden cache dirs,
 * and direct `.meta` paths.
 */
export function validateUnityAssetRelativePath(
  rawPath: string,
  options: {
    readonly requiredExtension?: ".unity" | ".prefab" | ".cs";
    readonly disallowMeta?: boolean;
  } = {}
): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unity asset path "${rawPath}" must be non-empty and free of control characters.`,
      { invalidPaths: [rawPath] }
    );
  }

  if (
    WINDOWS_DRIVE_PATTERN.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unity asset path "${rawPath}" must be relative to the Unity project (e.g. "Assets/..."), not absolute.`,
      { invalidPaths: [rawPath] }
    );
  }

  const posix = trimmed.replaceAll("\\", "/").replace(/^\.\//, "");
  if (posix.endsWith("/")) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unity asset path "${rawPath}" must identify a file, not a trailing-slash directory.`,
      { invalidPaths: [rawPath] }
    );
  }

  const segments = posix.split("/");
  if (segments.length < 2 || segments[0] !== "Assets") {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unity asset path "${rawPath}" must reside under "Assets/" (exact root segment "Assets").`,
      { invalidPaths: [rawPath] }
    );
  }

  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Unity asset path "${rawPath}" contains forbidden traversal or empty segment "${seg}".`,
        { invalidPaths: [rawPath] }
      );
    }
    if (seg.includes(":")) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Unity asset path "${rawPath}" contains forbidden colon character in segment "${seg}".`,
        { invalidPaths: [rawPath] }
      );
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(seg.toLowerCase())) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Unity asset path "${rawPath}" targets forbidden segment "${seg}".`,
        { invalidPaths: [rawPath] }
      );
    }
  }

  const lower = posix.toLowerCase();
  if (options.disallowMeta !== false && lower.endsWith(".meta")) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Direct .meta target "${rawPath}" is forbidden: Unity Editor manages .meta files automatically (ADR-08).`,
      { invalidPaths: [rawPath] }
    );
  }

  if (options.requiredExtension !== undefined && !lower.endsWith(options.requiredExtension)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unity path "${rawPath}" must end with "${options.requiredExtension}".`,
      { invalidPaths: [rawPath] }
    );
  }

  return posix;
}

function projectScopeRuleToRepoRelative(
  projectRelativePath: string,
  cleanRule: string
): string {
  const cleanPrefix = projectRelativePath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (cleanPrefix.length === 0) {
    return cleanRule;
  }
  const lowerRule = cleanRule.toLowerCase();
  const lowerPrefix = `${cleanPrefix.toLowerCase()}/`;
  if (lowerRule.startsWith(lowerPrefix)) {
    return cleanRule;
  }
  if (
    lowerRule.startsWith("assets/") ||
    lowerRule.startsWith("packages/") ||
    lowerRule.startsWith("projectsettings/")
  ) {
    return `${cleanPrefix}/${cleanRule}`;
  }
  return cleanRule;
}

function matchesTaskScope(
  projectRelativePath: string,
  repoRelativePath: string,
  taskScope: readonly string[] | undefined
): boolean {
  if (taskScope === undefined || taskScope.length === 0) {
    return true;
  }
  const target = normalizePathKey(repoRelativePath);
  for (const rawRule of taskScope) {
    const clean = rawRule
      .trim()
      .replaceAll("\\", "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (clean.length === 0) {
      continue;
    }
    if (
      clean.startsWith("/") ||
      WINDOWS_DRIVE_PATTERN.test(clean) ||
      clean.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      continue;
    }
    const repoRule = projectScopeRuleToRepoRelative(projectRelativePath, clean);
    if (repoRule.endsWith("/**")) {
      const prefix = normalizePathKey(repoRule.slice(0, -3));
      if (target === prefix || target.startsWith(`${prefix}/`)) {
        return true;
      }
      continue;
    }
    if (repoRule.endsWith("/*")) {
      const prefix = normalizePathKey(repoRule.slice(0, -2));
      if (target.startsWith(`${prefix}/`) && !target.slice(prefix.length + 1).includes("/")) {
        return true;
      }
      continue;
    }
    const ruleKey = normalizePathKey(repoRule);
    if (target === ruleKey || target.startsWith(`${ruleKey}/`)) {
      return true;
    }
  }
  return false;
}

export function toRepoRelativeUnityPath(
  projectRelativePath: string,
  unityAssetPath: string
): string {
  const cleanPrefix = projectRelativePath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return cleanPrefix.length > 0 ? `${cleanPrefix}/${unityAssetPath}` : unityAssetPath;
}

function assertWithinTaskScope(
  projectRelativePath: string,
  unityAssetPath: string,
  taskScope: readonly string[] | undefined
): void {
  const repoRel = toRepoRelativeUnityPath(projectRelativePath, unityAssetPath);
  if (!matchesTaskScope(projectRelativePath, repoRel, taskScope)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unity asset path "${repoRel}" falls outside authorized task scope [${(taskScope ?? []).join(", ")}].`,
      { invalidPaths: [repoRel] }
    );
  }
}

function validateVector3(
  vec: UnityVector3Spec | undefined,
  fallback: UnityVector3Spec,
  label: string
): { readonly present: boolean; readonly value: UnityVector3Spec } {
  if (vec === undefined) {
    return { present: false, value: fallback };
  }
  if (
    typeof vec.x !== "number" ||
    typeof vec.y !== "number" ||
    typeof vec.z !== "number" ||
    !Number.isFinite(vec.x) ||
    !Number.isFinite(vec.y) ||
    !Number.isFinite(vec.z)
  ) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Invalid Vector3 for ${label}: x, y, and z must be finite numbers.`
    );
  }
  return { present: true, value: { x: vec.x, y: vec.y, z: vec.z } };
}

function validateProjectScriptComponent(
  rawScriptPath: string,
  rawTypeName: string | undefined,
  nodeName: string,
  canonicalProjectRoot?: string
): SerializedUnityScriptComponent {
  const scriptPath = validateUnityAssetRelativePath(rawScriptPath, {
    requiredExtension: ".cs",
    disallowMeta: true
  });
  const segments = scriptPath.split("/");
  if (segments.length < 3 || segments[0] !== "Assets" || segments[1] !== "Scripts") {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Project script component "${scriptPath}" on GameObject "${nodeName}" must reside strictly under "Assets/Scripts/".`,
      { invalidPaths: [scriptPath] }
    );
  }
  if (segments.some((seg) => seg.toLowerCase() === "editor")) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Editor script "${scriptPath}" cannot be attached as a runtime scene/prefab component on GameObject "${nodeName}".`,
      { invalidPaths: [scriptPath] }
    );
  }

  let typeName = "";
  if (rawTypeName !== undefined && rawTypeName.trim().length > 0) {
    const trimmed = rawTypeName.trim();
    if (!CSHARP_TYPE_NAME_PATTERN.test(trimmed)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Invalid C# script typeName "${rawTypeName}" on GameObject "${nodeName}".`,
        { invalidPaths: [scriptPath] }
      );
    }
    typeName = trimmed;
  }

  if (canonicalProjectRoot !== undefined) {
    const diskCheck = inspectRelativePathInCanonicalRoot(canonicalProjectRoot, scriptPath);
    if (!diskCheck.safe) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        diskCheck.reason ?? `Unsafe script component path "${scriptPath}".`,
        { invalidPaths: [scriptPath] }
      );
    }
    if (!diskCheck.exists || diskCheck.leafKind !== "file") {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Project script component "${scriptPath}" on GameObject "${nodeName}" does not exist on disk in Unity project "${canonicalProjectRoot}".`,
        { invalidPaths: [scriptPath] }
      );
    }
  }

  return { scriptPath, typeName };
}

function flattenSceneObjects(
  roots: readonly UnitySceneObjectSpec[],
  canonicalProjectRoot?: string
): readonly SerializedUnitySceneNode[] {
  const flattened: SerializedUnitySceneNode[] = [];

  const visit = (spec: UnitySceneObjectSpec, parentIndex: number, depth: number): void => {
    if (depth > MAX_SCENE_OBJECT_DEPTH) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Scene/prefab hierarchy exceeds maximum allowed depth (${MAX_SCENE_OBJECT_DEPTH}).`
      );
    }
    if (flattened.length >= MAX_SCENE_NODES_PER_BUILD) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Scene/prefab hierarchy exceeds maximum allowed node count (${MAX_SCENE_NODES_PER_BUILD}).`
      );
    }

    const name = spec.name.trim();
    if (name.length === 0 || name.length > 128 || CONTROL_CHAR_PATTERN.test(name)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `GameObject name "${spec.name}" must be 1..128 characters without control characters.`
      );
    }

    const tag = (spec.tag ?? "").trim();
    if (tag.length > 64 || CONTROL_CHAR_PATTERN.test(tag)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `GameObject tag "${tag}" is invalid.`
      );
    }

    let primitiveType = "";
    if (spec.primitiveType !== undefined) {
      if (!(UNITY_PRIMITIVE_TYPES as readonly string[]).includes(spec.primitiveType)) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Unsupported primitiveType "${String(spec.primitiveType)}" on GameObject "${name}".`
        );
      }
      primitiveType = spec.primitiveType as UnityPrimitiveType;
    }

    const components: UnityBuiltinComponentType[] = [];
    for (const comp of spec.components ?? []) {
      if (!(UNITY_BUILTIN_COMPONENT_TYPES as readonly string[]).includes(comp)) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Unsupported built-in component "${String(comp)}" on GameObject "${name}". Custom project scripts must be declared via scriptComponents with an Assets/Scripts/.../*.cs scriptPath.`
        );
      }
      if (!components.includes(comp)) {
        components.push(comp);
      }
    }

    const scriptComponents: SerializedUnityScriptComponent[] = [];
    const seenScriptPaths = new Set<string>();
    for (const sc of spec.scriptComponents ?? []) {
      const validatedScript = validateProjectScriptComponent(
        sc.scriptPath,
        sc.typeName,
        name,
        canonicalProjectRoot
      );
      const key = normalizePathKey(validatedScript.scriptPath);
      if (!seenScriptPaths.has(key)) {
        seenScriptPaths.add(key);
        scriptComponents.push(validatedScript);
      }
    }

    const pos = validateVector3(spec.transform?.position, { x: 0, y: 0, z: 0 }, `${name}.position`);
    const rot = validateVector3(
      spec.transform?.rotationEuler,
      { x: 0, y: 0, z: 0 },
      `${name}.rotationEuler`
    );
    const scl = validateVector3(spec.transform?.scale, { x: 1, y: 1, z: 1 }, `${name}.scale`);

    const currentIndex = flattened.length;
    flattened.push({
      name,
      parentIndex,
      active: spec.active ?? true,
      tag,
      primitiveType,
      hasPosition: pos.present,
      position: pos.value,
      hasRotationEuler: rot.present,
      rotationEuler: rot.value,
      hasScale: scl.present,
      scale: scl.value,
      components,
      scriptComponents
    });

    for (const child of spec.children ?? []) {
      visit(child, currentIndex, depth + 1);
    }
  };

  for (const root of roots) {
    visit(root, -1, 0);
  }

  return flattened;
}

export function buildVerifyEnvironmentJobDescriptor(input: {
  readonly invocationId: string;
  readonly expectedProjectVersion: string;
  readonly payload?: VerifyEnvironmentJobInput;
}): FactoryBuilderJobDescriptor {
  const requested = input.payload?.requestedBuildTargets ?? ["android"];
  const validatedTargets: UnityBuildTarget[] = [];
  for (const target of requested) {
    if (!(UNITY_BUILD_TARGETS as readonly string[]).includes(target)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Unsupported Unity build target "${String(target)}".`
      );
    }
    if (!validatedTargets.includes(target)) {
      validatedTargets.push(target);
    }
  }

  return {
    schemaVersion: UNITY_BUILDER_JOB_SCHEMA_VERSION,
    invocationId: input.invocationId,
    operation: "verify_environment",
    expectedProjectVersion: input.expectedProjectVersion,
    verifyEnvironment: {
      requestedBuildTargets: validatedTargets.length > 0 ? validatedTargets : ["android"]
    }
  };
}

export function buildImportAssetsJobDescriptor(input: {
  readonly invocationId: string;
  readonly expectedProjectVersion: string;
  readonly canonicalProjectRoot: string;
  readonly projectRelativePath: string;
  readonly taskScope?: readonly string[];
  readonly payload: ImportAssetsJobInput;
}): FactoryBuilderJobDescriptor {
  if (!Array.isArray(input.payload.assetPaths) || input.payload.assetPaths.length === 0) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      "ImportAssets requires at least one existing Unity asset path under Assets/."
    );
  }
  if (input.payload.assetPaths.length > MAX_ASSETS_PER_IMPORT_JOB) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `ImportAssets supports at most ${MAX_ASSETS_PER_IMPORT_JOB} asset paths per invocation.`
    );
  }

  const normalizedPaths: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of input.payload.assetPaths) {
    const validated = validateUnityAssetRelativePath(rawPath, { disallowMeta: true });
    assertWithinTaskScope(input.projectRelativePath, validated, input.taskScope);

    const key = normalizePathKey(validated);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    // FCT-P1-03 imports ONLY pre-existing raw assets on disk; never fetches or generates files.
    const diskCheck = inspectRelativePathInCanonicalRoot(input.canonicalProjectRoot, validated);
    if (!diskCheck.safe) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        diskCheck.reason ?? `Unsafe asset path "${validated}".`,
        { invalidPaths: [validated] }
      );
    }
    if (!diskCheck.exists || diskCheck.leafKind !== "file") {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Raw asset "${validated}" does not exist as a regular file in Unity project "${input.canonicalProjectRoot}". FCT-P1-03 imports existing raw assets only.`,
        { invalidPaths: [validated] }
      );
    }

    normalizedPaths.push(validated);
  }

  const serializedImportSettings: SerializedUnityAssetImportSetting[] = [];
  const seenSettingKeys = new Set<string>();

  for (const setting of input.payload.importSettings ?? []) {
    const validatedSettingPath = validateUnityAssetRelativePath(setting.assetPath, {
      disallowMeta: true
    });
    const settingKey = normalizePathKey(validatedSettingPath);
    if (!seen.has(settingKey)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `importSettings references assetPath "${validatedSettingPath}" which is not present in importAssets.assetPaths.`,
        { invalidPaths: [validatedSettingPath] }
      );
    }
    if (seenSettingKeys.has(settingKey)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Duplicate importSettings entry for "${validatedSettingPath}".`,
        { invalidPaths: [validatedSettingPath] }
      );
    }
    seenSettingKeys.add(settingKey);

    if (!(UNITY_IMPORTERS as readonly string[]).includes(setting.importer)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Unsupported Unity importer "${String(setting.importer)}" for "${validatedSettingPath}".`,
        { invalidPaths: [validatedSettingPath] }
      );
    }

    let textureType = "";
    if (setting.textureType !== undefined) {
      const tt = setting.textureType.trim();
      const matched = UNITY_TEXTURE_TYPES.find((v) => v.toLowerCase() === tt.toLowerCase());
      if (matched === undefined) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Unsupported textureType "${setting.textureType}" for "${validatedSettingPath}" (allowed: ${UNITY_TEXTURE_TYPES.join(", ")}).`,
          { invalidPaths: [validatedSettingPath] }
        );
      }
      textureType = matched;
    }

    let hasPixelsPerUnit = false;
    let pixelsPerUnit = 100;
    if (setting.pixelsPerUnit !== undefined) {
      if (
        typeof setting.pixelsPerUnit !== "number" ||
        !Number.isFinite(setting.pixelsPerUnit) ||
        setting.pixelsPerUnit <= 0
      ) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Invalid pixelsPerUnit (${String(setting.pixelsPerUnit)}) for "${validatedSettingPath}"; must be a positive finite number.`,
          { invalidPaths: [validatedSettingPath] }
        );
      }
      hasPixelsPerUnit = true;
      pixelsPerUnit = setting.pixelsPerUnit;
    }

    let compression: UnityTextureCompressionName | "" = "";
    if (setting.compression !== undefined) {
      const comp = String(setting.compression).trim();
      const matched = UNITY_TEXTURE_COMPRESSIONS.find(
        (v) => v.toLowerCase() === comp.toLowerCase()
      );
      if (matched === undefined) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Unsupported Unity texture compression "${String(setting.compression)}" for "${validatedSettingPath}" (allowed: ${UNITY_TEXTURE_COMPRESSIONS.join(", ")}). Translate manifest values (none|low|normal|high) via mapManifestTextureCompressionToUnity first.`,
          { invalidPaths: [validatedSettingPath] }
        );
      }
      compression = matched;
    }

    let filterMode = "";
    if (setting.filterMode !== undefined) {
      if (!(UNITY_TEXTURE_FILTER_MODES as readonly string[]).includes(setting.filterMode)) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Unsupported filterMode "${String(setting.filterMode)}" for "${validatedSettingPath}".`,
          { invalidPaths: [validatedSettingPath] }
        );
      }
      filterMode = setting.filterMode;
    }

    let audioLoadType = "";
    if (setting.audioLoadType !== undefined) {
      if (!(UNITY_AUDIO_LOAD_TYPES as readonly string[]).includes(setting.audioLoadType)) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Unsupported audioLoadType "${String(setting.audioLoadType)}" for "${validatedSettingPath}".`,
          { invalidPaths: [validatedSettingPath] }
        );
      }
      audioLoadType = setting.audioLoadType;
    }

    serializedImportSettings.push({
      assetPath: validatedSettingPath,
      importer: setting.importer,
      textureType,
      hasPixelsPerUnit,
      pixelsPerUnit,
      compression,
      filterMode,
      hasGenerateMipmaps: setting.generateMipmaps !== undefined,
      generateMipmaps: setting.generateMipmaps ?? false,
      audioLoadType
    });
  }

  return {
    schemaVersion: UNITY_BUILDER_JOB_SCHEMA_VERSION,
    invocationId: input.invocationId,
    operation: "import_assets",
    expectedProjectVersion: input.expectedProjectVersion,
    importAssets: {
      assetPaths: normalizedPaths,
      importSettings: serializedImportSettings,
      forceUpdate: input.payload.forceUpdate ?? true,
      saveAssets: input.payload.saveAssets ?? true
    }
  };
}

export function buildSceneJobDescriptor(input: {
  readonly invocationId: string;
  readonly expectedProjectVersion: string;
  readonly canonicalProjectRoot: string;
  readonly projectRelativePath: string;
  readonly taskScope?: readonly string[];
  readonly payload: BuildSceneJobInput;
}): FactoryBuilderJobDescriptor {
  const scenePath = validateUnityAssetRelativePath(input.payload.scenePath, {
    requiredExtension: ".unity",
    disallowMeta: true
  });
  assertWithinTaskScope(input.projectRelativePath, scenePath, input.taskScope);

  const allowOverwrite = input.payload.allowOverwrite === true;
  const diskCheck = inspectRelativePathInCanonicalRoot(input.canonicalProjectRoot, scenePath);
  if (!diskCheck.safe) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      diskCheck.reason ?? `Unsafe scene path "${scenePath}".`,
      { invalidPaths: [scenePath] }
    );
  }
  if (diskCheck.exists && !allowOverwrite) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "BLOCKED",
      `Refusing to overwrite existing Unity scene "${scenePath}" without explicit allowOverwrite=true.`,
      { invalidPaths: [scenePath] }
    );
  }
  if (diskCheck.exists && diskCheck.leafKind !== "file") {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Target scene path "${scenePath}" exists on disk as a ${diskCheck.leafKind}, not a regular file.`,
      { invalidPaths: [scenePath] }
    );
  }

  const setup = input.payload.setup ?? "empty";
  if (setup !== "empty" && setup !== "default_camera_and_light") {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unsupported scene setup "${String(setup)}".`
    );
  }

  const nodes = flattenSceneObjects(input.payload.objects ?? [], input.canonicalProjectRoot);

  return {
    schemaVersion: UNITY_BUILDER_JOB_SCHEMA_VERSION,
    invocationId: input.invocationId,
    operation: "build_scene",
    expectedProjectVersion: input.expectedProjectVersion,
    buildScene: {
      scenePath,
      allowOverwrite,
      setup,
      nodes
    }
  };
}

export function buildPrefabsJobDescriptor(input: {
  readonly invocationId: string;
  readonly expectedProjectVersion: string;
  readonly canonicalProjectRoot: string;
  readonly projectRelativePath: string;
  readonly taskScope?: readonly string[];
  readonly payload: BuildPrefabsJobInput;
}): FactoryBuilderJobDescriptor {
  if (!Array.isArray(input.payload.prefabs) || input.payload.prefabs.length === 0) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      "BuildPrefabs requires at least one prefab build specification."
    );
  }
  if (input.payload.prefabs.length > MAX_PREFABS_PER_JOB) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `BuildPrefabs supports at most ${MAX_PREFABS_PER_JOB} prefabs per invocation.`
    );
  }

  const serializedPrefabs: SerializedBuildPrefabItem[] = [];
  const seen = new Set<string>();

  for (const item of input.payload.prefabs) {
    const prefabPath = validateUnityAssetRelativePath(item.prefabPath, {
      requiredExtension: ".prefab",
      disallowMeta: true
    });
    assertWithinTaskScope(input.projectRelativePath, prefabPath, input.taskScope);

    const key = normalizePathKey(prefabPath);
    if (seen.has(key)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Duplicate prefab output path "${prefabPath}" in a single BuildPrefabs job.`,
        { invalidPaths: [prefabPath] }
      );
    }
    seen.add(key);

    const allowOverwrite = item.allowOverwrite === true;
    const diskCheck = inspectRelativePathInCanonicalRoot(input.canonicalProjectRoot, prefabPath);
    if (!diskCheck.safe) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        diskCheck.reason ?? `Unsafe prefab path "${prefabPath}".`,
        { invalidPaths: [prefabPath] }
      );
    }
    if (diskCheck.exists && !allowOverwrite) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "BLOCKED",
        `Refusing to overwrite existing Unity prefab "${prefabPath}" without explicit allowOverwrite=true.`,
        { invalidPaths: [prefabPath] }
      );
    }
    if (diskCheck.exists && diskCheck.leafKind !== "file") {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Target prefab path "${prefabPath}" exists on disk as a ${diskCheck.leafKind}, not a regular file.`,
        { invalidPaths: [prefabPath] }
      );
    }

    const nodes = flattenSceneObjects([item.rootObject], input.canonicalProjectRoot);
    serializedPrefabs.push({
      prefabPath,
      allowOverwrite,
      nodes
    });
  }

  return {
    schemaVersion: UNITY_BUILDER_JOB_SCHEMA_VERSION,
    invocationId: input.invocationId,
    operation: "build_prefabs",
    expectedProjectVersion: input.expectedProjectVersion,
    buildPrefabs: {
      prefabs: serializedPrefabs
    }
  };
}

function validateBuildOutputPath(rawPath: string, expectedExt?: ".apk" | ".aab"): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Build output path "${rawPath}" must be non-empty and free of control characters.`,
      { invalidPaths: [rawPath] }
    );
  }
  const normalized = trimmed.replaceAll("\\", "/");
  if (normalized.split("/").some((seg) => seg === "..")) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Build output path "${rawPath}" must not contain parent traversal segments ("..").`,
      { invalidPaths: [rawPath] }
    );
  }
  if (expectedExt !== undefined && !normalized.toLowerCase().endsWith(expectedExt)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Android build output path "${rawPath}" must end with "${expectedExt}".`,
      { invalidPaths: [rawPath] }
    );
  }
  return trimmed;
}

function validateBuildSceneList(input: {
  readonly rawScenes: readonly string[] | undefined;
  readonly canonicalProjectRoot?: string | undefined;
  readonly projectRelativePath?: string | undefined;
  readonly taskScope?: readonly string[] | undefined;
}): string[] {
  if (input.rawScenes === undefined) {
    return [];
  }
  if (!Array.isArray(input.rawScenes)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      "Build scenes payload must be an array of Unity asset-relative .unity paths."
    );
  }

  const seen = new Set<string>();
  const validated: string[] = [];
  for (const rawScene of input.rawScenes) {
    if (typeof rawScene !== "string") {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Build scene entry must be a string (received ${typeof rawScene}).`
      );
    }
    const normalized = validateUnityAssetRelativePath(rawScene, { requiredExtension: ".unity" });
    const dedupeKey = normalizePathKey(normalized);
    if (seen.has(dedupeKey)) {
      throw new UnityRunnerError(
        "UNITY_JOB_INVALID",
        "FAIL",
        `Duplicate build scene "${normalized}" is not permitted.`,
        { invalidPaths: [normalized] }
      );
    }
    seen.add(dedupeKey);

    if (input.taskScope !== undefined && input.taskScope.length > 0) {
      assertWithinTaskScope(input.projectRelativePath ?? "", normalized, input.taskScope);
    }

    if (input.canonicalProjectRoot !== undefined) {
      const diskCheck = inspectRelativePathInCanonicalRoot(input.canonicalProjectRoot, normalized);
      if (!diskCheck.safe) {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          diskCheck.reason ?? `Unsafe build scene path "${normalized}".`,
          { invalidPaths: [normalized] }
        );
      }
      if (!diskCheck.exists || diskCheck.leafKind !== "file") {
        throw new UnityRunnerError(
          "UNITY_JOB_INVALID",
          "FAIL",
          `Requested build scene "${normalized}" does not exist as a regular file in Unity project "${input.canonicalProjectRoot}".`,
          { invalidPaths: [normalized] }
        );
      }
    }

    validated.push(normalized);
  }
  return validated;
}

export function buildAndroidJobDescriptor(input: {
  readonly invocationId: string;
  readonly expectedProjectVersion: string;
  readonly canonicalProjectRoot?: string;
  readonly projectRelativePath?: string;
  readonly taskScope?: readonly string[];
  readonly payload: BuildAndroidJobInput;
}): FactoryBuilderJobDescriptor {
  if (!(UNITY_ANDROID_OUTPUT_FORMATS as readonly string[]).includes(input.payload.outputFormat)) {
    throw new UnityRunnerError(
      "UNITY_JOB_INVALID",
      "FAIL",
      `Unsupported Android build outputFormat "${String(input.payload.outputFormat)}" (expected "apk" or "aab").`
    );
  }
  const expectedExt = input.payload.outputFormat === "aab" ? ".aab" : ".apk";
  const outputPath = validateBuildOutputPath(input.payload.outputPath, expectedExt);
  const scenes = validateBuildSceneList({
    rawScenes: input.payload.scenes,
    canonicalProjectRoot: input.canonicalProjectRoot,
    projectRelativePath: input.projectRelativePath,
    taskScope: input.taskScope
  });

  return {
    schemaVersion: UNITY_BUILDER_JOB_SCHEMA_VERSION,
    invocationId: input.invocationId,
    operation: "build_android",
    expectedProjectVersion: input.expectedProjectVersion,
    buildAndroid: {
      outputPath,
      outputFormat: input.payload.outputFormat,
      scenes,
      development: input.payload.development ?? true,
      allowDebugging: input.payload.allowDebugging ?? false,
      allowOverwrite: input.payload.allowOverwrite ?? false,
      forceDebugSigningOnly: true
    }
  };
}

export function buildExportIosJobDescriptor(input: {
  readonly invocationId: string;
  readonly expectedProjectVersion: string;
  readonly canonicalProjectRoot?: string;
  readonly projectRelativePath?: string;
  readonly taskScope?: readonly string[];
  readonly payload: ExportIosJobInput;
}): FactoryBuilderJobDescriptor {
  const outputDirectory = validateBuildOutputPath(input.payload.outputDirectory);
  const scenes = validateBuildSceneList({
    rawScenes: input.payload.scenes,
    canonicalProjectRoot: input.canonicalProjectRoot,
    projectRelativePath: input.projectRelativePath,
    taskScope: input.taskScope
  });

  return {
    schemaVersion: UNITY_BUILDER_JOB_SCHEMA_VERSION,
    invocationId: input.invocationId,
    operation: "export_ios",
    expectedProjectVersion: input.expectedProjectVersion,
    exportIos: {
      outputDirectory,
      scenes,
      development: input.payload.development ?? true,
      allowOverwrite: input.payload.allowOverwrite ?? false
    }
  };
}

/**
 * Strictly parses and verifies the machine-readable JSON result file produced by
 * `FactoryBuilder.cs`. Rejects malformed payloads, wrong schema versions, and stale
 * result files whose `invocationId` or `operation` do not match the active invocation.
 */
export function parseAndVerifyFactoryBuilderResult(
  rawJson: string,
  expected: {
    readonly invocationId: string;
    readonly operation: UnityBuilderOperation;
  }
):
  | { readonly ok: true; readonly result: FactoryBuilderResultPayload }
  | {
      readonly ok: false;
      readonly code: "UNITY_RESULT_INVALID" | "UNITY_RESULT_INVOCATION_MISMATCH";
      readonly reason: string;
    } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: `FactoryBuilder result file is not valid JSON: ${detail}`
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: "FactoryBuilder result payload must be a JSON object."
    };
  }

  if (parsed["schemaVersion"] !== UNITY_BUILDER_RESULT_SCHEMA_VERSION) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: `Unsupported FactoryBuilder result schemaVersion "${String(parsed["schemaVersion"])}" (expected "${UNITY_BUILDER_RESULT_SCHEMA_VERSION}").`
    };
  }

  if (parsed["invocationId"] !== expected.invocationId) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVOCATION_MISMATCH",
      reason: `FactoryBuilder result invocationId "${String(parsed["invocationId"])}" does not match current invocation "${expected.invocationId}"; refusing stale or mismatched result.`
    };
  }

  if (
    typeof parsed["operation"] !== "string" ||
    !(UNITY_BUILDER_OPERATIONS as readonly string[]).includes(parsed["operation"]) ||
    parsed["operation"] !== expected.operation
  ) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVOCATION_MISMATCH",
      reason: `FactoryBuilder result operation "${String(parsed["operation"])}" does not match requested operation "${expected.operation}".`
    };
  }

  const status = parsed["status"];
  if (status !== "PASS" && status !== "FAIL" && status !== "BLOCKED") {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: `FactoryBuilder result has invalid status "${String(status)}".`
    };
  }

  if (typeof parsed["succeeded"] !== "boolean") {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: "FactoryBuilder result is missing boolean succeeded field."
    };
  }

  if ((status === "PASS") !== parsed["succeeded"]) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: `FactoryBuilder result status="${status}" contradicts succeeded=${String(parsed["succeeded"])}.`
    };
  }

  if (typeof parsed["unityVersion"] !== "string" || parsed["unityVersion"].trim().length === 0) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: "FactoryBuilder result is missing a non-empty unityVersion string."
    };
  }

  if (typeof parsed["projectPath"] !== "string" || parsed["projectPath"].trim().length === 0) {
    return {
      ok: false,
      code: "UNITY_RESULT_INVALID",
      reason: "FactoryBuilder result is missing a non-empty projectPath string."
    };
  }

  const outputsRaw = Array.isArray(parsed["outputs"]) ? parsed["outputs"] : [];
  const outputs: FactoryBuilderOutputArtifact[] = [];
  for (let i = 0; i < outputsRaw.length; i += 1) {
    const item = outputsRaw[i];
    if (!isPlainObject(item) || typeof item["path"] !== "string" || item["path"].trim().length === 0) {
      return {
        ok: false,
        code: "UNITY_RESULT_INVALID",
        reason: `FactoryBuilder result outputs[${i}] is malformed.`
      };
    }
    const action = item["action"];
    if (typeof action !== "string" || !VALID_ACTIONS.has(action as FactoryBuilderOutputAction)) {
      return {
        ok: false,
        code: "UNITY_RESULT_INVALID",
        reason: `FactoryBuilder result outputs[${i}] has invalid action "${String(action)}".`
      };
    }
    const metaRaw = typeof item["metaPath"] === "string" ? item["metaPath"].trim() : "";
    outputs.push({
      path: item["path"].trim().replaceAll("\\", "/"),
      assetGuid: typeof item["assetGuid"] === "string" ? item["assetGuid"].trim() : "",
      action: action as FactoryBuilderOutputAction,
      metaPath: metaRaw.length > 0 ? metaRaw.replaceAll("\\", "/") : null
    });
  }

  const buildTargetsRaw = Array.isArray(parsed["buildTargetSupport"])
    ? parsed["buildTargetSupport"]
    : [];
  const buildTargetSupport: FactoryBuilderBuildTargetReport[] = [];
  for (const item of buildTargetsRaw) {
    if (
      isPlainObject(item) &&
      typeof item["target"] === "string" &&
      (UNITY_BUILD_TARGETS as readonly string[]).includes(item["target"]) &&
      typeof item["supported"] === "boolean"
    ) {
      buildTargetSupport.push({
        target: item["target"] as UnityBuildTarget,
        supported: item["supported"],
        detail: typeof item["detail"] === "string" ? item["detail"] : ""
      });
    }
  }

  const warnings = Array.isArray(parsed["warnings"])
    ? parsed["warnings"].filter((w): w is string => typeof w === "string")
    : [];
  const errors = Array.isArray(parsed["errors"])
    ? parsed["errors"].filter((e): e is string => typeof e === "string")
    : [];

  return {
    ok: true,
    result: {
      schemaVersion: UNITY_BUILDER_RESULT_SCHEMA_VERSION,
      invocationId: expected.invocationId,
      operation: expected.operation,
      status,
      succeeded: parsed["succeeded"],
      unityVersion: parsed["unityVersion"].trim(),
      projectPath: parsed["projectPath"].trim(),
      completedAtUtc:
        typeof parsed["completedAtUtc"] === "string" ? parsed["completedAtUtc"] : "",
      summary: typeof parsed["summary"] === "string" ? parsed["summary"] : "",
      buildTargetSupport,
      outputs,
      warnings,
      errors
    }
  };
}
