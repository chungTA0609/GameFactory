import type {
  AssetTextureCompression,
  UnityImporterKind
} from "./validators/asset-manifest.js";

/**
 * Narrow shared contracts for FCT-P1-03 (Unity-first CLI Adapter & C# Editor Builder),
 * aligned with FCT-P0-12 / M-05 process termination semantics and ADR-01 / ADR-08.
 *
 * Zero runtime dependencies, zero LLM dependencies.
 */

export const PROCESS_TERMINATION_KINDS = [
  "succeeded",
  "non_zero_exit",
  "timed_out",
  "aborted",
  "spawn_failed",
  "signal_terminated"
] as const;

export type ProcessTerminationKind = (typeof PROCESS_TERMINATION_KINDS)[number];

export const UNITY_VERIFICATION_STATUSES = [
  "PASS",
  "FAIL",
  "BLOCKED",
  "NOT_VERIFIED"
] as const;

export type UnityVerificationStatus = (typeof UNITY_VERIFICATION_STATUSES)[number];

export const UNITY_BUILDER_JOB_SCHEMA_VERSION = "1.0" as const;
export const UNITY_BUILDER_RESULT_SCHEMA_VERSION = "1.0" as const;

export const UNITY_BUILDER_OPERATIONS = [
  "verify_environment",
  "import_assets",
  "build_scene",
  "build_prefabs",
  "build_android",
  "export_ios"
] as const;

export type UnityBuilderOperation = (typeof UNITY_BUILDER_OPERATIONS)[number];

/**
 * Closed allowlist of C# Editor Builder entry points accepted by the Unity CLI adapter.
 * Arbitrary `-executeMethod` injection is strictly forbidden.
 */
export const UNITY_BUILDER_EXECUTE_METHODS: Readonly<Record<UnityBuilderOperation, string>> = {
  verify_environment: "FactoryBuilder.VerifyEnvironment",
  import_assets: "FactoryBuilder.ImportAssets",
  build_scene: "FactoryBuilder.BuildScene",
  build_prefabs: "FactoryBuilder.BuildPrefabs",
  build_android: "FactoryBuilder.BuildAndroid",
  export_ios: "FactoryBuilder.ExportIos"
};

export const UNITY_BUILD_TARGETS = ["android", "ios"] as const;
export type UnityBuildTarget = (typeof UNITY_BUILD_TARGETS)[number];

/**
 * Explicitly distinguishes installation-artifact evidence on disk from authoritative
 * Unity Editor API verification (`BuildPipeline.IsBuildTargetSupported`).
 */
export type UnityModuleVerificationState =
  | "verified_by_editor_api"
  | "installed_unverified_by_editor"
  | "unavailable"
  | "not_verified";

export interface UnityBuildTargetModuleStatus {
  readonly target: UnityBuildTarget;
  readonly state: UnityModuleVerificationState;
  readonly evidencePath: string | null;
  readonly detail: string;
}

export interface UnityProjectVersionInfo {
  readonly editorVersion: string;
  readonly editorVersionWithRevision: string | null;
  readonly rawText: string;
}

export interface UnityProjectMetadata {
  readonly canonicalWorktreeRoot: string;
  readonly canonicalProjectRoot: string;
  /** Empty string ("") when Unity project resides at worktree root; POSIX relative prefix otherwise (e.g. "unity"). */
  readonly projectRelativePath: string;
  readonly assetsDirectory: string;
  readonly projectSettingsDirectory: string;
  readonly projectVersionFile: string;
  readonly libraryDirectory: string;
  readonly libraryExists: boolean;
  readonly factoryBuilderScriptPath: string;
  readonly factoryBuilderScriptPresent: boolean;
  readonly projectVersion: UnityProjectVersionInfo;
}

export interface UnityVector3Spec {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface UnityTransformSpec {
  readonly position?: UnityVector3Spec;
  readonly rotationEuler?: UnityVector3Spec;
  readonly scale?: UnityVector3Spec;
}

export const UNITY_PRIMITIVE_TYPES = [
  "Cube",
  "Sphere",
  "Capsule",
  "Cylinder",
  "Plane",
  "Quad"
] as const;

export type UnityPrimitiveType = (typeof UNITY_PRIMITIVE_TYPES)[number];

export const UNITY_BUILTIN_COMPONENT_TYPES = [
  "Camera",
  "Light",
  "AudioListener",
  "BoxCollider",
  "SphereCollider",
  "CapsuleCollider",
  "Rigidbody",
  "Canvas",
  "RectTransform"
] as const;

export type UnityBuiltinComponentType = (typeof UNITY_BUILTIN_COMPONENT_TYPES)[number];

/**
 * Allowlisted project runtime MonoBehaviour script attachment descriptor.
 * Scripts MUST reside strictly under `Assets/Scripts/.../*.cs` (never `Assets/Editor/`),
 * are resolved via `AssetDatabase.LoadAssetAtPath<MonoScript>` (never arbitrary `Type.GetType`),
 * and must compile to a concrete `UnityEngine.MonoBehaviour` subclass.
 */
export interface UnityProjectScriptComponentSpec {
  readonly scriptPath: string;
  readonly typeName?: string;
}

export interface SerializedUnityScriptComponent {
  readonly scriptPath: string;
  readonly typeName: string;
}

/**
 * Hierarchical scene / prefab GameObject specification accepted by TypeScript callers.
 * Serialized into a flat parent-indexed node array for Unity JsonUtility compatibility.
 */
export interface UnitySceneObjectSpec {
  readonly name: string;
  readonly active?: boolean;
  readonly tag?: string;
  readonly primitiveType?: UnityPrimitiveType;
  readonly transform?: UnityTransformSpec;
  readonly components?: readonly UnityBuiltinComponentType[];
  readonly scriptComponents?: readonly UnityProjectScriptComponentSpec[];
  readonly children?: readonly UnitySceneObjectSpec[];
}

/**
 * Flat parent-indexed node representation written into FactoryBuilder job JSON so
 * Unity's built-in `JsonUtility` deserializes arbitrary hierarchies cleanly without
 * recursive-type serialization depth warnings.
 */
export interface SerializedUnitySceneNode {
  readonly name: string;
  /** -1 for root node; 0-based index into `nodes` for child of an earlier node. */
  readonly parentIndex: number;
  readonly active: boolean;
  readonly tag: string;
  readonly primitiveType: string;
  readonly hasPosition: boolean;
  readonly position: UnityVector3Spec;
  readonly hasRotationEuler: boolean;
  readonly rotationEuler: UnityVector3Spec;
  readonly hasScale: boolean;
  readonly scale: UnityVector3Spec;
  readonly components: readonly UnityBuiltinComponentType[];
  readonly scriptComponents: readonly SerializedUnityScriptComponent[];
}

export interface VerifyEnvironmentJobInput {
  readonly requestedBuildTargets?: readonly UnityBuildTarget[];
}

export const UNITY_TEXTURE_FILTER_MODES = ["point", "bilinear", "trilinear"] as const;
export type UnityTextureFilterMode = (typeof UNITY_TEXTURE_FILTER_MODES)[number];

export const UNITY_AUDIO_LOAD_TYPES = [
  "decompress_on_load",
  "compressed_in_memory",
  "streaming"
] as const;
export type UnityAudioLoadType = (typeof UNITY_AUDIO_LOAD_TYPES)[number];

export const UNITY_TEXTURE_TYPES = [
  "Default",
  "NormalMap",
  "GUI",
  "Sprite",
  "Cursor",
  "Lightmap",
  "SingleChannel"
] as const;
export type UnityTextureTypeName = (typeof UNITY_TEXTURE_TYPES)[number];

export const UNITY_TEXTURE_COMPRESSIONS = [
  "Uncompressed",
  "CompressedLQ",
  "Compressed",
  "CompressedHQ"
] as const;
export type UnityTextureCompressionName = (typeof UNITY_TEXTURE_COMPRESSIONS)[number];

/**
 * Deterministic canonical translation from P0-03 `ASSET_MANIFEST.json` compression values
 * (`none | low | normal | high`) to Unity `TextureImporterCompression` enum names.
 */
export const MANIFEST_TO_UNITY_TEXTURE_COMPRESSION: Readonly<
  Record<AssetTextureCompression, UnityTextureCompressionName>
> = {
  none: "Uncompressed",
  low: "CompressedLQ",
  normal: "Compressed",
  high: "CompressedHQ"
};

export function mapManifestTextureCompressionToUnity(
  compression: AssetTextureCompression
): UnityTextureCompressionName {
  switch (compression) {
    case "none":
      return "Uncompressed";
    case "low":
      return "CompressedLQ";
    case "normal":
      return "Compressed";
    case "high":
      return "CompressedHQ";
    default: {
      const exhaustive: never = compression;
      throw new Error(
        `Unsupported manifest texture compression "${String(exhaustive)}" (expected one of: none, low, normal, high).`
      );
    }
  }
}

/**
 * Per-asset Unity Editor importer settings mapped strictly from P0-03
 * `ASSET_MANIFEST.json` `import_config` fields (applied inside Unity via
 * `AssetImporter` / `TextureImporter` / `AudioImporter` APIs, never raw `.meta` edits).
 */
export interface UnityAssetImportSettingSpec {
  readonly assetPath: string;
  readonly importer: UnityImporterKind;
  readonly textureType?: string;
  readonly pixelsPerUnit?: number;
  readonly compression?: UnityTextureCompressionName;
  readonly filterMode?: UnityTextureFilterMode;
  readonly generateMipmaps?: boolean;
  readonly audioLoadType?: UnityAudioLoadType;
}

export interface SerializedUnityAssetImportSetting {
  readonly assetPath: string;
  readonly importer: UnityImporterKind;
  readonly textureType: string;
  readonly hasPixelsPerUnit: boolean;
  readonly pixelsPerUnit: number;
  readonly compression: UnityTextureCompressionName | "";
  readonly filterMode: string;
  readonly hasGenerateMipmaps: boolean;
  readonly generateMipmaps: boolean;
  readonly audioLoadType: string;
}

export interface ImportAssetsJobInput {
  /** Unity-project-relative `Assets/...` file paths for pre-existing raw assets to import. */
  readonly assetPaths: readonly string[];
  /** Optional manifest-defined Unity importer settings applied via Editor APIs during import. */
  readonly importSettings?: readonly UnityAssetImportSettingSpec[];
  readonly forceUpdate?: boolean;
  readonly saveAssets?: boolean;
}

export interface BuildSceneJobInput {
  /** Unity-project-relative `Assets/.../*.unity` output path. */
  readonly scenePath: string;
  /** Must be explicitly true to overwrite an existing scene file. Defaults to false. */
  readonly allowOverwrite?: boolean;
  readonly setup?: "empty" | "default_camera_and_light";
  readonly objects?: readonly UnitySceneObjectSpec[];
}

export interface BuildPrefabItemInput {
  /** Unity-project-relative `Assets/.../*.prefab` output path. */
  readonly prefabPath: string;
  readonly rootObject: UnitySceneObjectSpec;
  /** Must be explicitly true to overwrite/update an existing prefab asset. Defaults to false. */
  readonly allowOverwrite?: boolean;
}

export interface BuildPrefabsJobInput {
  readonly prefabs: readonly BuildPrefabItemInput[];
}

export interface SerializedVerifyEnvironmentPayload {
  readonly requestedBuildTargets: readonly UnityBuildTarget[];
}

export interface SerializedImportAssetsPayload {
  readonly assetPaths: readonly string[];
  readonly importSettings: readonly SerializedUnityAssetImportSetting[];
  readonly forceUpdate: boolean;
  readonly saveAssets: boolean;
}

export interface SerializedBuildScenePayload {
  readonly scenePath: string;
  readonly allowOverwrite: boolean;
  readonly setup: "empty" | "default_camera_and_light";
  readonly nodes: readonly SerializedUnitySceneNode[];
}

export interface SerializedBuildPrefabItem {
  readonly prefabPath: string;
  readonly allowOverwrite: boolean;
  readonly nodes: readonly SerializedUnitySceneNode[];
}

export interface SerializedBuildPrefabsPayload {
  readonly prefabs: readonly SerializedBuildPrefabItem[];
}

export const UNITY_ANDROID_OUTPUT_FORMATS = ["apk", "aab"] as const;
export type UnityAndroidOutputFormat = (typeof UNITY_ANDROID_OUTPUT_FORMATS)[number];

export interface BuildAndroidJobInput {
  /** Absolute or worktree-external output path ending in `.apk` or `.aab`. */
  readonly outputPath: string;
  readonly outputFormat: UnityAndroidOutputFormat;
  /** Optional explicit list of `Assets/.../*.unity` scene paths (defaults to EditorBuildSettings enabled scenes). */
  readonly scenes?: readonly string[];
  /** Internal build defaults to development=true; NEVER triggers production keystore signing (FCT-P2-03). */
  readonly development?: boolean;
  readonly allowDebugging?: boolean;
  readonly allowOverwrite?: boolean;
}

export interface SerializedBuildAndroidPayload {
  readonly outputPath: string;
  readonly outputFormat: UnityAndroidOutputFormat;
  readonly scenes: readonly string[];
  readonly development: boolean;
  readonly allowDebugging: boolean;
  readonly allowOverwrite: boolean;
  /** Hard safety flag: internal builds ALWAYS keep production keystore disabled. */
  readonly forceDebugSigningOnly: true;
}

export interface ExportIosJobInput {
  /** Output directory path where Unity exports the generated Xcode project. */
  readonly outputDirectory: string;
  readonly scenes?: readonly string[];
  readonly development?: boolean;
  readonly allowOverwrite?: boolean;
}

export interface SerializedExportIosPayload {
  readonly outputDirectory: string;
  readonly scenes: readonly string[];
  readonly development: boolean;
  readonly allowOverwrite: boolean;
}

/**
 * Versioned JSON job descriptor passed to `FactoryBuilder.cs` via `-factoryJobFile`.
 */
export interface FactoryBuilderJobDescriptor {
  readonly schemaVersion: typeof UNITY_BUILDER_JOB_SCHEMA_VERSION;
  readonly invocationId: string;
  readonly operation: UnityBuilderOperation;
  readonly expectedProjectVersion: string;
  readonly verifyEnvironment?: SerializedVerifyEnvironmentPayload;
  readonly importAssets?: SerializedImportAssetsPayload;
  readonly buildScene?: SerializedBuildScenePayload;
  readonly buildPrefabs?: SerializedBuildPrefabsPayload;
  readonly buildAndroid?: SerializedBuildAndroidPayload;
  readonly exportIos?: SerializedExportIosPayload;
}

export type FactoryBuilderOutputAction = "imported" | "created" | "updated" | "verified" | "built";

export interface FactoryBuilderOutputArtifact {
  readonly path: string;
  readonly assetGuid: string;
  readonly action: FactoryBuilderOutputAction;
  readonly metaPath: string | null;
}

export interface FactoryBuilderBuildTargetReport {
  readonly target: UnityBuildTarget;
  readonly supported: boolean;
  readonly detail: string;
}

/**
 * Machine-readable completion payload emitted by `FactoryBuilder.cs` to `-factoryResultFile`.
 * Verified strictly by `invocationId` and `operation` before the runner accepts exit code 0.
 */
export interface FactoryBuilderResultPayload {
  readonly schemaVersion: typeof UNITY_BUILDER_RESULT_SCHEMA_VERSION;
  readonly invocationId: string;
  readonly operation: UnityBuilderOperation;
  readonly status: "PASS" | "FAIL" | "BLOCKED";
  readonly succeeded: boolean;
  readonly unityVersion: string;
  readonly projectPath: string;
  readonly completedAtUtc: string;
  readonly summary: string;
  readonly buildTargetSupport: readonly FactoryBuilderBuildTargetReport[];
  readonly outputs: readonly FactoryBuilderOutputArtifact[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

/**
 * Narrow asset-import port reserved for future FCT-P1-04 (Deterministic Asset Pipeline)
 * integration. FCT-P1-03 exposes ONLY the Unity Editor import boundary; asset fetching,
 * generation, caching, and task scheduling remain strictly out of scope here.
 */
export interface UnityAssetImportRequest {
  readonly worktreePath: string;
  readonly unityProjectPath?: string;
  readonly assetPaths: readonly string[];
  readonly importSettings?: readonly UnityAssetImportSettingSpec[];
  readonly forceUpdate?: boolean;
  readonly saveAssets?: boolean;
  readonly taskScope?: readonly string[];
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly slotId: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly actor: string;
  readonly abortSignal?: AbortSignal;
}

export interface UnityAssetImportOutcome {
  readonly status: UnityVerificationStatus;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly terminationKind: ProcessTerminationKind | null;
  readonly summary: string;
  readonly importedAssets: readonly FactoryBuilderOutputArtifact[];
  readonly errorCode: string | null;
  readonly errorSlice: string | null;
  readonly provenanceReceipt: unknown | null;
}

export interface UnityAssetImportPort {
  importExistingAssets(request: UnityAssetImportRequest): Promise<UnityAssetImportOutcome>;
}

export interface UnityPrefabBuildRequest {
  readonly worktreePath: string;
  readonly unityProjectPath?: string;
  readonly prefabs: readonly BuildPrefabItemInput[];
  readonly taskScope?: readonly string[];
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly specRevisionId: string;
  readonly specRevision: string;
  readonly expectedSnapshotHash: string;
  readonly taskId: string;
  readonly taskKey: string;
  readonly attemptId: string;
  readonly slotId: string;
  readonly leaseId: string;
  readonly holderId: string;
  readonly fencingToken: number;
  readonly actor: string;
  readonly abortSignal?: AbortSignal;
}

export interface UnityPrefabBuildOutcome {
  readonly status: UnityVerificationStatus;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly terminationKind: ProcessTerminationKind | null;
  readonly summary: string;
  readonly builtPrefabs: readonly FactoryBuilderOutputArtifact[];
  readonly errorCode: string | null;
  readonly errorSlice: string | null;
  readonly provenanceReceipt: unknown | null;
}

export interface UnityPrefabBuildPort {
  buildPrefabs(request: UnityPrefabBuildRequest): Promise<UnityPrefabBuildOutcome>;
}
