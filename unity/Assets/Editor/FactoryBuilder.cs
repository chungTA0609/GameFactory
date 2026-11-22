#if UNITY_EDITOR
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEngine;

/// <summary>
/// Controlled Unity Editor batchmode entry points for Mobile Game Agent Factory (FCT-P1-03).
///
/// Architectural invariants:
/// - Editor-only script (#if UNITY_EDITOR under Assets/Editor/) — never compiled into player builds.
/// - All scene (.unity), prefab (.prefab), and asset import (.meta) mutations go exclusively
///   through Unity Editor APIs (AssetDatabase, EditorSceneManager, PrefabUtility; ADR-08).
/// - Accepts versioned JSON job descriptors via -factoryJobFile and emits machine-readable JSON
///   results with exact invocationId correlation to -factoryResultFile (outside Assets/).
/// - Zero external dependencies (UnityEngine / UnityEditor / System BCL only).
/// </summary>
public static class FactoryBuilder
{
    private const string ExpectedJobSchemaVersion = "1.0";
    private const string ResultSchemaVersion = "1.0";
    private const int MaxHierarchyDepth = 16;
    private const int MaxNodesPerBuild = 256;

    // -------------------------------------------------------------------------
    // Public -executeMethod Entry Points
    // -------------------------------------------------------------------------

    /// <summary>
    /// Non-destructive environment and build-target verification entry point.
    /// Invoked via: -executeMethod FactoryBuilder.VerifyEnvironment
    /// </summary>
    public static void VerifyEnvironment()
    {
        ExecuteEntryPoint("verify_environment", (ctx, result) =>
        {
            var targets = new List<string>();
            if (ctx.Job != null &&
                ctx.Job.verifyEnvironment != null &&
                ctx.Job.verifyEnvironment.requestedBuildTargets != null &&
                ctx.Job.verifyEnvironment.requestedBuildTargets.Length > 0)
            {
                targets.AddRange(ctx.Job.verifyEnvironment.requestedBuildTargets);
            }
            else
            {
                targets.Add("android");
            }

            var reports = new List<BuildTargetReportDto>();
            foreach (var rawTarget in targets)
            {
                var target = (rawTarget ?? string.Empty).Trim().ToLowerInvariant();
                if (target == "android")
                {
                    var supported = BuildPipeline.IsBuildTargetSupported(
                        BuildTargetGroup.Android,
                        BuildTarget.Android
                    );
                    reports.Add(new BuildTargetReportDto
                    {
                        target = "android",
                        supported = supported,
                        detail = supported
                            ? "BuildPipeline.IsBuildTargetSupported(Android) returned true."
                            : "BuildPipeline.IsBuildTargetSupported(Android) returned false; install Unity Android Build Support module."
                    });
                }
                else if (target == "ios")
                {
                    var supported = BuildPipeline.IsBuildTargetSupported(
                        BuildTargetGroup.iOS,
                        BuildTarget.iOS
                    );
                    reports.Add(new BuildTargetReportDto
                    {
                        target = "ios",
                        supported = supported,
                        detail = supported
                            ? "BuildPipeline.IsBuildTargetSupported(iOS) returned true."
                            : "BuildPipeline.IsBuildTargetSupported(iOS) returned false; install Unity iOS Build Support module."
                    });
                }
                else
                {
                    result.AddWarning("Ignored unsupported requested build target: " + rawTarget);
                }
            }

            result.buildTargetSupport = reports.ToArray();
            result.AddOutput(new OutputArtifactDto
            {
                path = "ProjectSettings/ProjectVersion.txt",
                assetGuid = string.Empty,
                action = "verified",
                metaPath = string.Empty
            });

            result.status = "PASS";
            result.succeeded = true;
            result.summary = string.Format(
                "Unity {0} verified project \"{1}\" ({2} build target(s) checked).",
                Application.unityVersion,
                ctx.ProjectRoot,
                reports.Count
            );
        });
    }

    /// <summary>
    /// Imports pre-existing raw assets through Unity's AssetDatabase without fetching or generating files.
    /// Preserves existing GUIDs and allows Unity Editor to generate/maintain .meta files automatically.
    /// Invoked via: -executeMethod FactoryBuilder.ImportAssets
    /// </summary>
    public static void ImportAssets()
    {
        ExecuteEntryPoint("import_assets", (ctx, result) =>
        {
            if (ctx.Job == null || ctx.Job.importAssets == null)
            {
                result.Fail("ImportAssets requires a valid -factoryJobFile with an importAssets payload.");
                return;
            }

            var payload = ctx.Job.importAssets;
            if (payload.assetPaths == null || payload.assetPaths.Length == 0)
            {
                result.Fail("importAssets.assetPaths must contain at least one existing Assets/... path.");
                return;
            }

            var importOptions = ImportAssetOptions.ForceSynchronousImport;
            if (payload.forceUpdate)
            {
                importOptions |= ImportAssetOptions.ForceUpdate;
            }

            var settingsByPath = new Dictionary<string, AssetImportSettingDto>(StringComparer.OrdinalIgnoreCase);
            if (payload.importSettings != null)
            {
                foreach (var setting in payload.importSettings)
                {
                    if (setting == null || string.IsNullOrWhiteSpace(setting.assetPath))
                    {
                        continue;
                    }
                    string normalizedSettingPath;
                    string settingPathErr;
                    if (!TryValidateUnityAssetPath(setting.assetPath, null, out normalizedSettingPath, out settingPathErr))
                    {
                        result.Fail(settingPathErr);
                        return;
                    }
                    settingsByPath[normalizedSettingPath] = setting;
                }
            }

            var importedCount = 0;
            foreach (var rawPath in payload.assetPaths)
            {
                string assetPath;
                string validationError;
                if (!TryValidateUnityAssetPath(rawPath, null, out assetPath, out validationError))
                {
                    result.Fail(validationError);
                    return;
                }

                var fullDiskPath = ResolveAbsolutePathInsideProject(ctx.ProjectRoot, assetPath);
                if (string.IsNullOrEmpty(fullDiskPath) || !File.Exists(fullDiskPath))
                {
                    result.Fail("Raw asset does not exist on disk: " + assetPath);
                    return;
                }

                var existingGuid = AssetDatabase.AssetPathToGUID(assetPath);
                AssetDatabase.ImportAsset(assetPath, importOptions);

                AssetImportSettingDto importSetting;
                if (settingsByPath.TryGetValue(assetPath, out importSetting))
                {
                    string settingError;
                    if (!TryApplyAssetImportSettings(assetPath, importSetting, out settingError))
                    {
                        result.Fail(settingError);
                        return;
                    }
                }

                var postGuid = AssetDatabase.AssetPathToGUID(assetPath);
                if (string.IsNullOrEmpty(postGuid))
                {
                    result.Fail("Unity AssetDatabase failed to assign/verify a GUID after importing: " + assetPath);
                    return;
                }

                if (!string.IsNullOrEmpty(existingGuid) &&
                    !string.Equals(existingGuid, postGuid, StringComparison.OrdinalIgnoreCase))
                {
                    result.Fail(string.Format(
                        "GUID preservation check failed for \"{0}\" (before={1}, after={2}).",
                        assetPath,
                        existingGuid,
                        postGuid
                    ));
                    return;
                }

                var metaAssetPath = assetPath + ".meta";
                var metaDiskPath = fullDiskPath + ".meta";
                if (!File.Exists(metaDiskPath))
                {
                    AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
                }

                if (!File.Exists(metaDiskPath))
                {
                    result.Fail("Unity did not produce expected .meta file for imported asset: " + assetPath);
                    return;
                }

                var loaded = AssetDatabase.LoadMainAssetAtPath(assetPath);
                if (loaded == null)
                {
                    result.AddWarning("AssetDatabase.LoadMainAssetAtPath returned null for non-object asset: " + assetPath);
                }

                result.AddOutput(new OutputArtifactDto
                {
                    path = assetPath,
                    assetGuid = postGuid,
                    action = "imported",
                    metaPath = metaAssetPath
                });
                importedCount++;
            }

            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            if (payload.saveAssets)
            {
                AssetDatabase.SaveAssets();
            }

            result.status = "PASS";
            result.succeeded = true;
            result.summary = string.Format(
                "Imported {0} existing raw asset(s) via Unity AssetDatabase.",
                importedCount
            );
        });
    }

    /// <summary>
    /// Creates and saves a Unity scene exclusively via EditorSceneManager APIs.
    /// Invoked via: -executeMethod FactoryBuilder.BuildScene
    /// </summary>
    public static void BuildScene()
    {
        ExecuteEntryPoint("build_scene", (ctx, result) =>
        {
            if (ctx.Job == null || ctx.Job.buildScene == null)
            {
                result.Fail("BuildScene requires a valid -factoryJobFile with a buildScene payload.");
                return;
            }

            ExecuteBuildScenePayload(ctx.ProjectRoot, ctx.Job.buildScene, result);
        });
    }

    /// <summary>
    /// Controlled in-Editor entry point allowing authorized Editor helper scripts (such as
    /// ItemSelectionSceneBuilderConfig) to construct a Unity scene through the exact same
    /// validated FactoryBuilder.BuildScene pipeline without ever editing .unity YAML directly.
    /// </summary>
    public static bool BuildSceneFromJson(string rawJobJson, out string summary)
    {
        var projectRoot = Directory.GetParent(Application.dataPath)?.FullName ?? Application.dataPath;
        var invocationId = "editor-" + Guid.NewGuid().ToString("N");
        var result = new ResultBuilder("build_scene", invocationId, projectRoot);

        if (string.IsNullOrWhiteSpace(rawJobJson))
        {
            summary = "BuildSceneFromJson requires a non-empty JSON job descriptor.";
            return false;
        }

        JobDescriptorDto job;
        try
        {
            job = JsonUtility.FromJson<JobDescriptorDto>(rawJobJson);
        }
        catch (Exception ex)
        {
            summary = "Failed to parse scene job JSON: " + ex.Message;
            return false;
        }

        if (job == null || job.buildScene == null)
        {
            summary = "Scene job JSON is missing a valid buildScene payload.";
            return false;
        }

        if (!string.Equals(job.schemaVersion, ExpectedJobSchemaVersion, StringComparison.Ordinal))
        {
            summary = string.Format(
                "Unsupported job schemaVersion \"{0}\" (expected \"{1}\").",
                job.schemaVersion ?? "<null>",
                ExpectedJobSchemaVersion
            );
            return false;
        }

        if (!string.Equals(job.operation, "build_scene", StringComparison.Ordinal))
        {
            summary = string.Format(
                "Job operation \"{0}\" must be \"build_scene\".",
                job.operation ?? "<null>"
            );
            return false;
        }

        ExecuteBuildScenePayload(projectRoot, job.buildScene, result);
        var built = result.Build();
        summary = !string.IsNullOrEmpty(built.summary)
            ? built.summary
            : (built.errors != null && built.errors.Length > 0 ? string.Join("; ", built.errors) : "BuildSceneFromJson completed.");
        return built.succeeded && string.Equals(built.status, "PASS", StringComparison.Ordinal);
    }

    private static void ExecuteBuildScenePayload(
        string projectRoot,
        BuildScenePayloadDto payload,
        ResultBuilder result
    )
    {
            string scenePath;
            string validationError;
            if (!TryValidateUnityAssetPath(payload.scenePath, ".unity", out scenePath, out validationError))
            {
                result.Fail(validationError);
                return;
            }

            var fullScenePath = ResolveAbsolutePathInsideProject(projectRoot, scenePath);
            if (string.IsNullOrEmpty(fullScenePath))
            {
                result.Fail("Scene path resolved outside Unity project root: " + scenePath);
                return;
            }

            var existedBefore = File.Exists(fullScenePath);
            if (existedBefore && !payload.allowOverwrite)
            {
                result.Block("Refusing to overwrite existing Unity scene without allowOverwrite=true: " + scenePath);
                return;
            }

            string folderError;
            if (!EnsureAssetParentFolders(scenePath, out folderError))
            {
                result.Fail(folderError);
                return;
            }

            NewSceneSetup setupMode;
            var rawSetup = (payload.setup ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(rawSetup) ||
                string.Equals(rawSetup, "empty", StringComparison.OrdinalIgnoreCase))
            {
                setupMode = NewSceneSetup.EmptyScene;
            }
            else if (string.Equals(rawSetup, "default_camera_and_light", StringComparison.OrdinalIgnoreCase))
            {
                setupMode = NewSceneSetup.DefaultGameObjects;
            }
            else
            {
                result.Fail(string.Format(
                    "Unsupported buildScene.setup \"{0}\" (allowed: \"empty\", \"default_camera_and_light\").",
                    rawSetup
                ));
                return;
            }

            var scene = EditorSceneManager.NewScene(setupMode, NewSceneMode.Single);

            if (payload.nodes != null && payload.nodes.Length > 0)
            {
                string buildError;
                List<GameObject> created;
                if (!TryInstantiateNodeHierarchy(payload.nodes, out created, out buildError))
                {
                    result.Fail(buildError);
                    return;
                }
            }

            var saved = EditorSceneManager.SaveScene(scene, scenePath);
            if (!saved)
            {
                result.Fail("EditorSceneManager.SaveScene returned false for: " + scenePath);
                return;
            }

            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            AssetDatabase.SaveAssets();

            if (!File.Exists(fullScenePath))
            {
                result.Fail("Saved scene file was not found on disk after SaveScene: " + scenePath);
                return;
            }

            var sceneGuid = AssetDatabase.AssetPathToGUID(scenePath);
            if (string.IsNullOrEmpty(sceneGuid))
            {
                result.Fail("Unity did not register an AssetDatabase GUID for saved scene: " + scenePath);
                return;
            }

            var metaPath = File.Exists(fullScenePath + ".meta") ? scenePath + ".meta" : string.Empty;
            result.AddOutput(new OutputArtifactDto
            {
                path = scenePath,
                assetGuid = sceneGuid,
                action = existedBefore ? "updated" : "created",
                metaPath = metaPath
            });

            result.status = "PASS";
            result.succeeded = true;
            result.summary = string.Format(
                "{0} Unity scene \"{1}\" via EditorSceneManager (GUID={2}).",
                existedBefore ? "Updated" : "Created",
                scenePath,
                sceneGuid
            );
    }

    /// <summary>
    /// Creates or updates Unity prefabs exclusively via PrefabUtility.SaveAsPrefabAsset.
    /// Preserves existing prefab GUIDs when updating an explicitly authorized prefab.
    /// Invoked via: -executeMethod FactoryBuilder.BuildPrefabs
    /// </summary>
    public static void BuildPrefabs()
    {
        ExecuteEntryPoint("build_prefabs", (ctx, result) =>
        {
            if (ctx.Job == null || ctx.Job.buildPrefabs == null)
            {
                result.Fail("BuildPrefabs requires a valid -factoryJobFile with a buildPrefabs payload.");
                return;
            }

            var items = ctx.Job.buildPrefabs.prefabs;
            if (items == null || items.Length == 0)
            {
                result.Fail("buildPrefabs.prefabs must contain at least one prefab specification.");
                return;
            }

            var builtCount = 0;
            foreach (var item in items)
            {
                if (item == null)
                {
                    result.Fail("Encountered null prefab item in buildPrefabs.prefabs.");
                    return;
                }

                string prefabPath;
                string validationError;
                if (!TryValidateUnityAssetPath(item.prefabPath, ".prefab", out prefabPath, out validationError))
                {
                    result.Fail(validationError);
                    return;
                }

                var fullPrefabPath = ResolveAbsolutePathInsideProject(ctx.ProjectRoot, prefabPath);
                if (string.IsNullOrEmpty(fullPrefabPath))
                {
                    result.Fail("Prefab path resolved outside Unity project root: " + prefabPath);
                    return;
                }

                var existedBefore = File.Exists(fullPrefabPath);
                if (existedBefore && !item.allowOverwrite)
                {
                    result.Block("Refusing to overwrite existing Unity prefab without allowOverwrite=true: " + prefabPath);
                    return;
                }

                var existingGuid = existedBefore ? AssetDatabase.AssetPathToGUID(prefabPath) : string.Empty;

                if (item.nodes == null || item.nodes.Length == 0)
                {
                    result.Fail("Prefab specification requires at least one root node: " + prefabPath);
                    return;
                }

                for (var n = 1; n < item.nodes.Length; n++)
                {
                    if (item.nodes[n] != null && item.nodes[n].parentIndex == -1)
                    {
                        result.Fail("Prefab specification must have exactly one root node (index 0): " + prefabPath);
                        return;
                    }
                }

                string folderError;
                if (!EnsureAssetParentFolders(prefabPath, out folderError))
                {
                    result.Fail(folderError);
                    return;
                }

                List<GameObject> createdObjects = null;
                try
                {
                    string buildError;
                    if (!TryInstantiateNodeHierarchy(item.nodes, out createdObjects, out buildError))
                    {
                        result.Fail(buildError);
                        return;
                    }

                    if (createdObjects == null || createdObjects.Count == 0 || createdObjects[0] == null)
                    {
                        result.Fail("Failed to construct root GameObject for prefab: " + prefabPath);
                        return;
                    }

                    var rootObject = createdObjects[0];
                    bool saveSucceeded;
                    var savedAsset = PrefabUtility.SaveAsPrefabAsset(rootObject, prefabPath, out saveSucceeded);
                    if (!saveSucceeded || savedAsset == null)
                    {
                        result.Fail("PrefabUtility.SaveAsPrefabAsset failed for: " + prefabPath);
                        return;
                    }
                }
                finally
                {
                    DestroyRoots(createdObjects);
                }

                AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);

                var postGuid = AssetDatabase.AssetPathToGUID(prefabPath);
                if (string.IsNullOrEmpty(postGuid))
                {
                    result.Fail("Unity did not assign/register a GUID for prefab: " + prefabPath);
                    return;
                }

                if (existedBefore &&
                    !string.IsNullOrEmpty(existingGuid) &&
                    !string.Equals(existingGuid, postGuid, StringComparison.OrdinalIgnoreCase))
                {
                    result.Fail(string.Format(
                        "GUID preservation check failed for updated prefab \"{0}\" (before={1}, after={2}).",
                        prefabPath,
                        existingGuid,
                        postGuid
                    ));
                    return;
                }

                var metaPath = File.Exists(fullPrefabPath + ".meta") ? prefabPath + ".meta" : string.Empty;
                result.AddOutput(new OutputArtifactDto
                {
                    path = prefabPath,
                    assetGuid = postGuid,
                    action = existedBefore ? "updated" : "created",
                    metaPath = metaPath
                });
                builtCount++;
            }

            AssetDatabase.SaveAssets();

            result.status = "PASS";
            result.succeeded = true;
            result.summary = string.Format(
                "Built {0} prefab asset(s) via Unity PrefabUtility.",
                builtCount
            );
        });
    }

    /// <summary>
    /// Internal Android APK/AAB player build via official Unity BuildPipeline APIs (FCT-P2-01).
    /// Always enforces debug-only internal signing (`PlayerSettings.Android.useCustomKeystore = false`);
    /// production release signing is strictly isolated to FCT-P2-03 after explicit human release approval.
    /// Invoked via: -executeMethod FactoryBuilder.BuildAndroid
    /// </summary>
    public static void BuildAndroid()
    {
        ExecuteEntryPoint("build_android", (ctx, result) =>
        {
            if (ctx.Job == null || ctx.Job.buildAndroid == null)
            {
                result.Fail("BuildAndroid requires a valid -factoryJobFile with a buildAndroid payload.");
                return;
            }

            if (!BuildPipeline.IsBuildTargetSupported(BuildTargetGroup.Android, BuildTarget.Android))
            {
                result.Block("Android Build Support module is not installed or unsupported by this Unity Editor.");
                return;
            }

            var payload = ctx.Job.buildAndroid;
            if (string.IsNullOrWhiteSpace(payload.outputPath))
            {
                result.Fail("buildAndroid.outputPath must be a non-empty file path.");
                return;
            }

            var format = (payload.outputFormat ?? string.Empty).Trim().ToLowerInvariant();
            if (format != "apk" && format != "aab")
            {
                result.Fail("buildAndroid.outputFormat must be \"apk\" or \"aab\".");
                return;
            }

            var expectedExt = format == "aab" ? ".aab" : ".apk";
            var fullOutputPath = Path.GetFullPath(payload.outputPath.Trim());
            if (!fullOutputPath.EndsWith(expectedExt, StringComparison.OrdinalIgnoreCase))
            {
                result.Fail("buildAndroid.outputPath must end with " + expectedExt + ": " + fullOutputPath);
                return;
            }

            var existedBefore = File.Exists(fullOutputPath);
            if (existedBefore && !payload.allowOverwrite)
            {
                result.Block("Refusing to overwrite existing Android artifact without allowOverwrite=true: " + fullOutputPath);
                return;
            }

            var outputDir = Path.GetDirectoryName(fullOutputPath);
            if (!string.IsNullOrEmpty(outputDir) && !Directory.Exists(outputDir))
            {
                Directory.CreateDirectory(outputDir);
            }

            var scenes = ResolveBuildScenes(payload.scenes, result);
            if (scenes == null)
            {
                return;
            }

            // Preserve debug-only internal signing invariant (FCT-P2-01 vs FCT-P2-03, V3R-001):
            // Unity's `PlayerSettings.Android.useCustomKeystore = false` ALWAYS signs the output
            // APK/AAB with Unity's default Android debug key regardless of `BuildOptions.Development`.
            // Production signing credentials NEVER enter Unity Editor.
            var previousUseCustomKeystore = PlayerSettings.Android.useCustomKeystore;
            var previousBuildAppBundle = EditorUserBuildSettings.buildAppBundle;
            try
            {
                PlayerSettings.Android.useCustomKeystore = false;
                EditorUserBuildSettings.buildAppBundle = (format == "aab");

                var options = BuildOptions.None;
                if (payload.development)
                {
                    options |= BuildOptions.Development;
                }
                if (payload.allowDebugging)
                {
                    options |= BuildOptions.AllowDebugging;
                }

                var buildPlayerOptions = new BuildPlayerOptions
                {
                    scenes = scenes,
                    locationPathName = fullOutputPath,
                    target = BuildTarget.Android,
                    targetGroup = BuildTargetGroup.Android,
                    options = options
                };

                var report = BuildPipeline.BuildPlayer(buildPlayerOptions);
                var summary = report.summary;
                if (summary.result != BuildResult.Succeeded)
                {
                    result.Fail(string.Format(
                        "Unity Android {0} build ended with result={1} (errors={2}, warnings={3}).",
                        format.ToUpperInvariant(),
                        summary.result,
                        summary.totalErrors,
                        summary.totalWarnings
                    ));
                    return;
                }

                if (!File.Exists(fullOutputPath))
                {
                    result.Fail("Unity BuildPipeline reported Succeeded, but output artifact is missing on disk: " + fullOutputPath);
                    return;
                }

                var buildConfigLabel = payload.development
                    ? "development"
                    : "non-development release candidate";

                result.buildTargetSupport = new[]
                {
                    new BuildTargetReportDto
                    {
                        target = "android",
                        supported = true,
                        detail = "BuildPipeline.BuildPlayer(Android) completed."
                    }
                };
                result.AddOutput(new OutputArtifactDto
                {
                    path = fullOutputPath,
                    assetGuid = string.Empty,
                    action = "built",
                    metaPath = string.Empty
                });
                result.status = "PASS";
                result.succeeded = true;
                result.summary = string.Format(
                    "Built Android {0} artifact at \"{1}\" ({2} bytes; buildConfig={3}; signing=Unity default debug key [useCustomKeystore=false]).",
                    format.ToUpperInvariant(),
                    fullOutputPath,
                    new FileInfo(fullOutputPath).Length,
                    buildConfigLabel
                );
            }
            finally
            {
                PlayerSettings.Android.useCustomKeystore = previousUseCustomKeystore;
                EditorUserBuildSettings.buildAppBundle = previousBuildAppBundle;
            }
        });
    }

    /// <summary>
    /// Optional Unity iOS Xcode project export via official BuildPipeline APIs (FCT-P2-05).
    /// Xcode archive, signing, and IPA export remain strictly on an authorized macOS runner.
    /// Invoked via: -executeMethod FactoryBuilder.ExportIos
    /// </summary>
    public static void ExportIos()
    {
        ExecuteEntryPoint("export_ios", (ctx, result) =>
        {
            if (ctx.Job == null || ctx.Job.exportIos == null)
            {
                result.Fail("ExportIos requires a valid -factoryJobFile with an exportIos payload.");
                return;
            }

            if (!BuildPipeline.IsBuildTargetSupported(BuildTargetGroup.iOS, BuildTarget.iOS))
            {
                result.Block("iOS Build Support module is not installed or unsupported by this Unity Editor.");
                return;
            }

            var payload = ctx.Job.exportIos;
            if (string.IsNullOrWhiteSpace(payload.outputDirectory))
            {
                result.Fail("exportIos.outputDirectory must be a non-empty directory path.");
                return;
            }

            var fullOutputDir = Path.GetFullPath(payload.outputDirectory.Trim());
            if (Directory.Exists(fullOutputDir) && Directory.EnumerateFileSystemEntries(fullOutputDir).Any() && !payload.allowOverwrite)
            {
                result.Block("Refusing to overwrite non-empty iOS Xcode export directory without allowOverwrite=true: " + fullOutputDir);
                return;
            }

            Directory.CreateDirectory(fullOutputDir);

            var scenes = ResolveBuildScenes(payload.scenes, result);
            if (scenes == null)
            {
                return;
            }

            var options = payload.development ? BuildOptions.Development : BuildOptions.None;
            var buildPlayerOptions = new BuildPlayerOptions
            {
                scenes = scenes,
                locationPathName = fullOutputDir,
                target = BuildTarget.iOS,
                targetGroup = BuildTargetGroup.iOS,
                options = options
            };

            var report = BuildPipeline.BuildPlayer(buildPlayerOptions);
            var summary = report.summary;
            if (summary.result != BuildResult.Succeeded)
            {
                result.Fail(string.Format(
                    "Unity iOS Xcode export ended with result={0} (errors={1}, warnings={2}).",
                    summary.result,
                    summary.totalErrors,
                    summary.totalWarnings
                ));
                return;
            }

            var xcodeProjPath = Path.Combine(fullOutputDir, "Unity-iPhone.xcodeproj");
            if (!Directory.Exists(xcodeProjPath))
            {
                result.Fail("Unity iOS export reported Succeeded, but Unity-iPhone.xcodeproj was not found at: " + xcodeProjPath);
                return;
            }

            result.buildTargetSupport = new[]
            {
                new BuildTargetReportDto
                {
                    target = "ios",
                    supported = true,
                    detail = "BuildPipeline.BuildPlayer(iOS) exported Xcode project."
                }
            };
            result.AddOutput(new OutputArtifactDto
            {
                path = fullOutputDir,
                assetGuid = string.Empty,
                action = "built",
                metaPath = string.Empty
            });
            result.status = "PASS";
            result.succeeded = true;
            result.summary = string.Format(
                "Exported Unity iOS Xcode project to \"{0}\" (archive/signing deferred to authorized macOS runner).",
                fullOutputDir
            );
        });
    }

    private static string[] ResolveBuildScenes(string[] requestedScenes, ResultBuilder result)
    {
        if (requestedScenes != null && requestedScenes.Length > 0)
        {
            var validated = new List<string>();
            foreach (var rawScene in requestedScenes)
            {
                string scenePath;
                string err;
                if (!TryValidateUnityAssetPath(rawScene, ".unity", out scenePath, out err))
                {
                    result.Fail(err);
                    return null;
                }
                validated.Add(scenePath);
            }
            return validated.ToArray();
        }

        var enabledScenes = EditorBuildSettings.scenes
            .Where(s => s != null && s.enabled && !string.IsNullOrWhiteSpace(s.path))
            .Select(s => s.path)
            .ToArray();
        if (enabledScenes.Length == 0)
        {
            result.Block("No scenes specified in build payload and EditorBuildSettings.scenes has no enabled scenes.");
            return null;
        }
        return enabledScenes;
    }

    // -------------------------------------------------------------------------
    // Core Execution Harness & Result Emission
    // -------------------------------------------------------------------------

    private static void ExecuteEntryPoint(
        string operation,
        Action<ExecutionContext, ResultBuilder> body
    )
    {
        var args = ParseCommandLineArgs(Environment.GetCommandLineArgs());
        var invocationId = GetArg(args, "-factoryInvocationId");
        var jobFilePath = GetArg(args, "-factoryJobFile");
        var resultFilePath = GetArg(args, "-factoryResultFile");

        var projectRoot = Directory.GetParent(Application.dataPath)?.FullName ?? Application.dataPath;
        var result = new ResultBuilder(operation, invocationId ?? string.Empty, projectRoot);

        try
        {
            if (string.IsNullOrEmpty(invocationId))
            {
                result.Fail("Missing required CLI argument -factoryInvocationId.");
                FinalizeExecution(resultFilePath, result);
                return;
            }

            if (string.IsNullOrEmpty(resultFilePath))
            {
                result.Fail("Missing required CLI argument -factoryResultFile.");
                FinalizeExecution(null, result);
                return;
            }

            if (IsPathInsideDirectory(resultFilePath, Application.dataPath))
            {
                result.Fail("Refusing -factoryResultFile inside Assets/; temporary result files must stay outside Assets/.");
                FinalizeExecution(null, result);
                return;
            }

            JobDescriptorDto job = null;
            if (!string.IsNullOrEmpty(jobFilePath))
            {
                if (!File.Exists(jobFilePath))
                {
                    result.Fail("Specified -factoryJobFile does not exist: " + jobFilePath);
                    FinalizeExecution(resultFilePath, result);
                    return;
                }

                var rawJobJson = File.ReadAllText(jobFilePath);
                job = JsonUtility.FromJson<JobDescriptorDto>(rawJobJson);
                if (job == null)
                {
                    result.Fail("Failed to parse JSON job descriptor from -factoryJobFile.");
                    FinalizeExecution(resultFilePath, result);
                    return;
                }

                if (!string.Equals(job.schemaVersion, ExpectedJobSchemaVersion, StringComparison.Ordinal))
                {
                    result.Fail(string.Format(
                        "Unsupported job schemaVersion \"{0}\" (expected \"{1}\").",
                        job.schemaVersion ?? "<null>",
                        ExpectedJobSchemaVersion
                    ));
                    FinalizeExecution(resultFilePath, result);
                    return;
                }

                if (!string.Equals(job.invocationId, invocationId, StringComparison.Ordinal))
                {
                    result.Fail(string.Format(
                        "Job invocationId \"{0}\" does not match CLI -factoryInvocationId \"{1}\".",
                        job.invocationId ?? "<null>",
                        invocationId
                    ));
                    FinalizeExecution(resultFilePath, result);
                    return;
                }

                if (!string.Equals(job.operation, operation, StringComparison.Ordinal))
                {
                    result.Fail(string.Format(
                        "Job operation \"{0}\" does not match invoked method operation \"{1}\".",
                        job.operation ?? "<null>",
                        operation
                    ));
                    FinalizeExecution(resultFilePath, result);
                    return;
                }

                if (!string.IsNullOrEmpty(job.expectedProjectVersion) &&
                    !string.Equals(job.expectedProjectVersion.Trim(), Application.unityVersion.Trim(), StringComparison.OrdinalIgnoreCase))
                {
                    result.Block(string.Format(
                        "Unity Editor version mismatch: expected \"{0}\", running \"{1}\". Silent project upgrade/downgrade is forbidden.",
                        job.expectedProjectVersion.Trim(),
                        Application.unityVersion.Trim()
                    ));
                    FinalizeExecution(resultFilePath, result);
                    return;
                }
            }
            else if (!string.Equals(operation, "verify_environment", StringComparison.Ordinal))
            {
                result.Fail("Operation \"" + operation + "\" requires -factoryJobFile.");
                FinalizeExecution(resultFilePath, result);
                return;
            }

            var context = new ExecutionContext(projectRoot, invocationId, job);
            body(context, result);
        }
        catch (Exception ex)
        {
            result.Fail(string.Format("Unhandled {0}: {1}", ex.GetType().Name, ex.Message));
        }

        FinalizeExecution(resultFilePath, result);
    }

    private static void FinalizeExecution(string resultFilePath, ResultBuilder result)
    {
        var dto = result.Build();
        var json = JsonUtility.ToJson(dto, true);

        if (!string.IsNullOrEmpty(resultFilePath) && !IsPathInsideDirectory(resultFilePath, Application.dataPath))
        {
            try
            {
                var fullResultPath = Path.GetFullPath(resultFilePath);
                var parentDir = Path.GetDirectoryName(fullResultPath);
                if (!string.IsNullOrEmpty(parentDir) && !Directory.Exists(parentDir))
                {
                    Directory.CreateDirectory(parentDir);
                }

                var tempPath = fullResultPath + ".tmp";
                File.WriteAllText(tempPath, json + "\n");
                if (File.Exists(fullResultPath))
                {
                    File.Delete(fullResultPath);
                }
                File.Move(tempPath, fullResultPath);
            }
            catch (Exception ex)
            {
                Debug.LogError("[FactoryBuilder:ERROR] Failed to write result file: " + ex.Message);
                dto.status = "FAIL";
                dto.succeeded = false;
            }
        }

        if (dto.succeeded)
        {
            Debug.Log(string.Format(
                "[FactoryBuilder:RESULT] invocationId={0} operation={1} status={2} unityVersion={3} outputs={4}",
                dto.invocationId,
                dto.operation,
                dto.status,
                dto.unityVersion,
                dto.outputs != null ? dto.outputs.Length : 0
            ));
        }
        else
        {
            Debug.LogError(string.Format(
                "[FactoryBuilder:ERROR] invocationId={0} operation={1} status={2} summary={3}",
                dto.invocationId,
                dto.operation,
                dto.status,
                dto.summary
            ));
        }

        if (Application.isBatchMode)
        {
            EditorApplication.Exit(dto.succeeded ? 0 : 1);
        }
    }

    // -------------------------------------------------------------------------
    // Manifest-Defined Unity AssetImporter Configuration (FCT-P1-04)
    // -------------------------------------------------------------------------

    private static bool TryApplyAssetImportSettings(
        string assetPath,
        AssetImportSettingDto setting,
        out string error
    )
    {
        error = string.Empty;
        var importer = AssetImporter.GetAtPath(assetPath);
        if (importer == null)
        {
            error = "Unity AssetImporter.GetAtPath returned null for: " + assetPath;
            return false;
        }

        var kind = (setting.importer ?? string.Empty).Trim().ToLowerInvariant();
        if (kind == "texture_2d" || kind == "sprite_2d")
        {
            var texImporter = importer as TextureImporter;
            if (texImporter == null)
            {
                error = string.Format(
                    "Asset \"{0}\" expected TextureImporter for manifest importer \"{1}\", but Unity resolved {2}.",
                    assetPath,
                    kind,
                    importer.GetType().Name
                );
                return false;
            }

            if (kind == "sprite_2d")
            {
                texImporter.textureType = TextureImporterType.Sprite;
            }

            if (!string.IsNullOrWhiteSpace(setting.textureType))
            {
                TextureImporterType parsedType;
                if (!TryParseTextureImporterType(setting.textureType, out parsedType))
                {
                    error = "Unsupported textureType \"" + setting.textureType + "\" for asset: " + assetPath;
                    return false;
                }
                texImporter.textureType = parsedType;
            }

            if (setting.hasPixelsPerUnit)
            {
                if (setting.pixelsPerUnit <= 0f || float.IsNaN(setting.pixelsPerUnit) || float.IsInfinity(setting.pixelsPerUnit))
                {
                    error = "Invalid pixelsPerUnit for asset: " + assetPath;
                    return false;
                }
                texImporter.spritePixelsPerUnit = setting.pixelsPerUnit;
            }

            if (!string.IsNullOrWhiteSpace(setting.filterMode))
            {
                FilterMode parsedFilter;
                if (!TryParseFilterMode(setting.filterMode, out parsedFilter))
                {
                    error = "Unsupported filterMode \"" + setting.filterMode + "\" for asset: " + assetPath;
                    return false;
                }
                texImporter.filterMode = parsedFilter;
            }

            if (setting.hasGenerateMipmaps)
            {
                texImporter.mipmapEnabled = setting.generateMipmaps;
            }

            if (!string.IsNullOrWhiteSpace(setting.compression))
            {
                TextureImporterCompression parsedComp;
                if (!TryParseTextureCompression(setting.compression, out parsedComp))
                {
                    error = "Unsupported texture compression \"" + setting.compression + "\" for asset: " + assetPath;
                    return false;
                }
                texImporter.textureCompression = parsedComp;
            }

            texImporter.SaveAndReimport();
            return true;
        }

        if (kind == "audio_clip")
        {
            var audioImporter = importer as AudioImporter;
            if (audioImporter == null)
            {
                error = string.Format(
                    "Asset \"{0}\" expected AudioImporter for manifest importer \"audio_clip\", but Unity resolved {1}.",
                    assetPath,
                    importer.GetType().Name
                );
                return false;
            }

            if (!string.IsNullOrWhiteSpace(setting.audioLoadType))
            {
                AudioClipLoadType parsedLoadType;
                if (!TryParseAudioLoadType(setting.audioLoadType, out parsedLoadType))
                {
                    error = "Unsupported audioLoadType \"" + setting.audioLoadType + "\" for asset: " + assetPath;
                    return false;
                }
                var sampleSettings = audioImporter.defaultSampleSettings;
                sampleSettings.loadType = parsedLoadType;
                audioImporter.defaultSampleSettings = sampleSettings;
                audioImporter.SaveAndReimport();
            }

            return true;
        }

        if (kind == "model")
        {
            var modelImporter = importer as ModelImporter;
            if (modelImporter == null)
            {
                error = string.Format(
                    "Asset \"{0}\" expected ModelImporter for manifest importer \"model\", but Unity resolved {1}.",
                    assetPath,
                    importer.GetType().Name
                );
                return false;
            }
            return true;
        }

        if (kind == "font")
        {
            var fontImporter = importer as TrueTypeFontImporter;
            if (fontImporter == null)
            {
                error = string.Format(
                    "Asset \"{0}\" expected TrueTypeFontImporter for manifest importer \"font\", but Unity resolved {1}.",
                    assetPath,
                    importer.GetType().Name
                );
                return false;
            }
            return true;
        }

        if (kind == "default" || string.IsNullOrEmpty(kind))
        {
            return true;
        }

        error = "Unsupported Unity importer kind \"" + setting.importer + "\" for asset: " + assetPath;
        return false;
    }

    private static bool TryParseTextureImporterType(string raw, out TextureImporterType parsed)
    {
        switch ((raw ?? string.Empty).Trim().ToLowerInvariant())
        {
            case "default":
                parsed = TextureImporterType.Default;
                return true;
            case "normalmap":
                parsed = TextureImporterType.NormalMap;
                return true;
            case "gui":
                parsed = TextureImporterType.GUI;
                return true;
            case "sprite":
                parsed = TextureImporterType.Sprite;
                return true;
            case "cursor":
                parsed = TextureImporterType.Cursor;
                return true;
            case "lightmap":
                parsed = TextureImporterType.Lightmap;
                return true;
            case "singlechannel":
                parsed = TextureImporterType.SingleChannel;
                return true;
            default:
                parsed = TextureImporterType.Default;
                return false;
        }
    }

    private static bool TryParseFilterMode(string raw, out FilterMode parsed)
    {
        switch ((raw ?? string.Empty).Trim().ToLowerInvariant())
        {
            case "point":
                parsed = FilterMode.Point;
                return true;
            case "bilinear":
                parsed = FilterMode.Bilinear;
                return true;
            case "trilinear":
                parsed = FilterMode.Trilinear;
                return true;
            default:
                parsed = FilterMode.Bilinear;
                return false;
        }
    }

    private static bool TryParseTextureCompression(string raw, out TextureImporterCompression parsed)
    {
        switch ((raw ?? string.Empty).Trim().ToLowerInvariant())
        {
            case "uncompressed":
                parsed = TextureImporterCompression.Uncompressed;
                return true;
            case "compressedlq":
                parsed = TextureImporterCompression.CompressedLQ;
                return true;
            case "compressed":
                parsed = TextureImporterCompression.Compressed;
                return true;
            case "compressedhq":
                parsed = TextureImporterCompression.CompressedHQ;
                return true;
            default:
                parsed = TextureImporterCompression.Compressed;
                return false;
        }
    }

    private static bool TryParseAudioLoadType(string raw, out AudioClipLoadType parsed)
    {
        switch ((raw ?? string.Empty).Trim().ToLowerInvariant())
        {
            case "decompress_on_load":
                parsed = AudioClipLoadType.DecompressOnLoad;
                return true;
            case "compressed_in_memory":
                parsed = AudioClipLoadType.CompressedInMemory;
                return true;
            case "streaming":
                parsed = AudioClipLoadType.Streaming;
                return true;
            default:
                parsed = AudioClipLoadType.DecompressOnLoad;
                return false;
        }
    }

    // -------------------------------------------------------------------------
    // Scene & Prefab Construction Helpers
    // -------------------------------------------------------------------------

    private static bool TryInstantiateNodeHierarchy(
        SceneNodeDto[] nodes,
        out List<GameObject> created,
        out string error
    )
    {
        created = new List<GameObject>();
        error = string.Empty;

        if (nodes.Length > MaxNodesPerBuild)
        {
            error = string.Format("Node count ({0}) exceeds maximum allowed ({1}).", nodes.Length, MaxNodesPerBuild);
            return false;
        }

        var depths = new int[nodes.Length];

        for (var i = 0; i < nodes.Length; i++)
        {
            var node = nodes[i];
            if (node == null)
            {
                error = "Encountered null node at index " + i + ".";
                DestroyRoots(created);
                return false;
            }

            var nodeName = (node.name ?? string.Empty).Trim();
            if (string.IsNullOrEmpty(nodeName))
            {
                error = "Node at index " + i + " has an empty name.";
                DestroyRoots(created);
                return false;
            }

            if (node.parentIndex < -1 || node.parentIndex >= i)
            {
                error = string.Format(
                    "Node \"{0}\" at index {1} has invalid parentIndex {2} (must be -1 or < {1}).",
                    nodeName,
                    i,
                    node.parentIndex
                );
                DestroyRoots(created);
                return false;
            }

            var depth = node.parentIndex == -1 ? 0 : depths[node.parentIndex] + 1;
            if (depth > MaxHierarchyDepth)
            {
                error = string.Format(
                    "Node \"{0}\" exceeds maximum hierarchy depth ({1}).",
                    nodeName,
                    MaxHierarchyDepth
                );
                DestroyRoots(created);
                return false;
            }
            depths[i] = depth;

            GameObject go;
            if (!string.IsNullOrEmpty(node.primitiveType))
            {
                PrimitiveType prim;
                if (!Enum.TryParse(node.primitiveType, false, out prim))
                {
                    error = "Unsupported primitiveType \"" + node.primitiveType + "\" on node \"" + nodeName + "\".";
                    DestroyRoots(created);
                    return false;
                }
                go = GameObject.CreatePrimitive(prim);
                go.name = nodeName;
            }
            else
            {
                go = new GameObject(nodeName);
            }

            if (node.parentIndex >= 0)
            {
                go.transform.SetParent(created[node.parentIndex].transform, false);
            }

            if (node.hasPosition && node.position != null)
            {
                go.transform.localPosition = new Vector3(node.position.x, node.position.y, node.position.z);
            }
            if (node.hasRotationEuler && node.rotationEuler != null)
            {
                go.transform.localEulerAngles = new Vector3(
                    node.rotationEuler.x,
                    node.rotationEuler.y,
                    node.rotationEuler.z
                );
            }
            if (node.hasScale && node.scale != null)
            {
                go.transform.localScale = new Vector3(node.scale.x, node.scale.y, node.scale.z);
            }

            if (!string.IsNullOrEmpty(node.tag))
            {
                try
                {
                    go.tag = node.tag.Trim();
                }
                catch (Exception ex)
                {
                    error = string.Format("Invalid Unity tag \"{0}\" on node \"{1}\": {2}", node.tag, nodeName, ex.Message);
                    created.Add(go);
                    DestroyRoots(created);
                    return false;
                }
            }

            if (node.components != null)
            {
                foreach (var compName in node.components)
                {
                    string compError;
                    if (!TryAttachBuiltinComponent(go, compName, out compError))
                    {
                        error = compError;
                        created.Add(go);
                        DestroyRoots(created);
                        return false;
                    }
                }
            }

            if (node.scriptComponents != null)
            {
                foreach (var scriptSpec in node.scriptComponents)
                {
                    string scriptError;
                    if (!TryAttachProjectScriptComponent(go, scriptSpec, out scriptError))
                    {
                        error = scriptError;
                        created.Add(go);
                        DestroyRoots(created);
                        return false;
                    }
                }
            }

            go.SetActive(node.active);
            created.Add(go);
        }

        return true;
    }

    private static bool TryAttachBuiltinComponent(GameObject go, string componentName, out string error)
    {
        error = string.Empty;
        switch ((componentName ?? string.Empty).Trim())
        {
            case "Camera":
                if (go.GetComponent<Camera>() == null) go.AddComponent<Camera>();
                return true;
            case "Light":
                if (go.GetComponent<Light>() == null) go.AddComponent<Light>();
                return true;
            case "AudioListener":
                if (go.GetComponent<AudioListener>() == null) go.AddComponent<AudioListener>();
                return true;
            case "BoxCollider":
                if (go.GetComponent<BoxCollider>() == null) go.AddComponent<BoxCollider>();
                return true;
            case "SphereCollider":
                if (go.GetComponent<SphereCollider>() == null) go.AddComponent<SphereCollider>();
                return true;
            case "CapsuleCollider":
                if (go.GetComponent<CapsuleCollider>() == null) go.AddComponent<CapsuleCollider>();
                return true;
            case "Rigidbody":
                if (go.GetComponent<Rigidbody>() == null) go.AddComponent<Rigidbody>();
                return true;
            case "Canvas":
                if (go.GetComponent<Canvas>() == null) go.AddComponent<Canvas>();
                return true;
            case "RectTransform":
                if (go.GetComponent<RectTransform>() == null) go.AddComponent<RectTransform>();
                return true;
            default:
                error = "Unsupported built-in component \"" + componentName + "\" on GameObject \"" + go.name + "\". Custom runtime MonoBehaviours must use scriptComponents with an Assets/Scripts/.../*.cs scriptPath.";
                return false;
        }
    }

    private static bool TryAttachProjectScriptComponent(
        GameObject go,
        ScriptComponentDto spec,
        out string error
    )
    {
        error = string.Empty;
        if (spec == null || string.IsNullOrWhiteSpace(spec.scriptPath))
        {
            error = "Encountered empty scriptComponent specification on GameObject \"" + go.name + "\".";
            return false;
        }

        string normalizedScriptPath;
        string pathError;
        if (!TryValidateUnityAssetPath(spec.scriptPath, ".cs", out normalizedScriptPath, out pathError))
        {
            error = pathError;
            return false;
        }

        var segments = normalizedScriptPath.Split('/');
        if (segments.Length < 3 ||
            !string.Equals(segments[0], "Assets", StringComparison.Ordinal) ||
            !string.Equals(segments[1], "Scripts", StringComparison.Ordinal))
        {
            error = "Project script component \"" + normalizedScriptPath + "\" on GameObject \"" + go.name + "\" must reside strictly under Assets/Scripts/.";
            return false;
        }

        foreach (var seg in segments)
        {
            if (string.Equals(seg, "Editor", StringComparison.OrdinalIgnoreCase))
            {
                error = "Editor script \"" + normalizedScriptPath + "\" cannot be attached to runtime GameObject \"" + go.name + "\".";
                return false;
            }
        }

        var monoScript = AssetDatabase.LoadAssetAtPath<MonoScript>(normalizedScriptPath);
        if (monoScript == null)
        {
            error = "Project MonoScript asset not found at \"" + normalizedScriptPath + "\" for GameObject \"" + go.name + "\".";
            return false;
        }

        var scriptType = monoScript.GetClass();
        if (scriptType == null)
        {
            error = "MonoScript at \"" + normalizedScriptPath + "\" did not resolve to a compiled class (verify class name matches file name and scripts compiled cleanly).";
            return false;
        }

        if (!typeof(MonoBehaviour).IsAssignableFrom(scriptType) ||
            scriptType.IsAbstract ||
            scriptType.IsInterface ||
            scriptType.IsGenericTypeDefinition)
        {
            error = "Script type \"" + scriptType.FullName + "\" at \"" + normalizedScriptPath + "\" is not a concrete UnityEngine.MonoBehaviour subclass.";
            return false;
        }

        var assemblyName = scriptType.Assembly != null ? scriptType.Assembly.GetName().Name : string.Empty;
        if (string.Equals(assemblyName, "UnityEditor", StringComparison.OrdinalIgnoreCase) ||
            assemblyName.EndsWith("-Editor", StringComparison.OrdinalIgnoreCase))
        {
            error = "Refusing to attach editor-assembly type \"" + scriptType.FullName + "\" to runtime GameObject \"" + go.name + "\".";
            return false;
        }

        if (!string.IsNullOrWhiteSpace(spec.typeName))
        {
            var expectedTypeName = spec.typeName.Trim();
            if (!string.Equals(scriptType.FullName, expectedTypeName, StringComparison.Ordinal))
            {
                error = string.Format(
                    "Script \"{0}\" resolved to type \"{1}\", which does not match expected typeName \"{2}\".",
                    normalizedScriptPath,
                    scriptType.FullName,
                    expectedTypeName
                );
                return false;
            }
        }

        if (go.GetComponent(scriptType) == null)
        {
            var attached = go.AddComponent(scriptType);
            if (attached == null)
            {
                error = "Unity failed to attach MonoBehaviour \"" + scriptType.FullName + "\" onto GameObject \"" + go.name + "\".";
                return false;
            }
        }

        return true;
    }

    private static void DestroyRoots(List<GameObject> objects)
    {
        if (objects == null) return;
        for (var i = objects.Count - 1; i >= 0; i--)
        {
            if (objects[i] != null && objects[i].transform.parent == null)
            {
                UnityEngine.Object.DestroyImmediate(objects[i]);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Path & Folder Safety Helpers
    // -------------------------------------------------------------------------

    private static bool TryValidateUnityAssetPath(
        string rawPath,
        string requiredExtension,
        out string normalizedPath,
        out string error
    )
    {
        normalizedPath = string.Empty;
        error = string.Empty;

        if (string.IsNullOrWhiteSpace(rawPath))
        {
            error = "Asset path must be non-empty.";
            return false;
        }

        var trimmed = rawPath.Trim();
        if (Path.IsPathRooted(trimmed) || trimmed.StartsWith("/") || trimmed.StartsWith("\\"))
        {
            error = "Asset path must be relative under Assets/: " + rawPath;
            return false;
        }

        var posix = trimmed.Replace('\\', '/');
        if (posix.EndsWith("/"))
        {
            error = "Asset path must target a file, not a directory: " + rawPath;
            return false;
        }

        var segments = posix.Split('/');
        if (segments.Length < 2 || !string.Equals(segments[0], "Assets", StringComparison.Ordinal))
        {
            error = "Asset path must start with \"Assets/\": " + rawPath;
            return false;
        }

        foreach (var seg in segments)
        {
            if (string.IsNullOrEmpty(seg) || seg == "." || seg == "..")
            {
                error = "Asset path contains forbidden traversal or empty segment: " + rawPath;
                return false;
            }
            var lowerSeg = seg.ToLowerInvariant();
            if (lowerSeg == ".git" || lowerSeg == "library" || lowerSeg == "temp" || lowerSeg == "projectsettings")
            {
                error = "Asset path targets forbidden directory segment \"" + seg + "\": " + rawPath;
                return false;
            }
        }

        if (posix.EndsWith(".meta", StringComparison.OrdinalIgnoreCase))
        {
            error = "Direct .meta manipulation is forbidden; Unity manages .meta files automatically: " + rawPath;
            return false;
        }

        if (!string.IsNullOrEmpty(requiredExtension) &&
            !posix.EndsWith(requiredExtension, StringComparison.OrdinalIgnoreCase))
        {
            error = "Asset path \"" + rawPath + "\" must end with \"" + requiredExtension + "\".";
            return false;
        }

        normalizedPath = posix;
        return true;
    }

    private static string ResolveAbsolutePathInsideProject(string projectRoot, string assetRelativePath)
    {
        var fullRoot = Path.GetFullPath(projectRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var fullCandidate = Path.GetFullPath(Path.Combine(fullRoot, assetRelativePath.Replace('/', Path.DirectorySeparatorChar)));
        var prefix = fullRoot + Path.DirectorySeparatorChar;
        if (!fullCandidate.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            return string.Empty;
        }
        return fullCandidate;
    }

    private static bool IsPathInsideDirectory(string candidatePath, string directoryPath)
    {
        try
        {
            var fullDir = Path.GetFullPath(directoryPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            var fullCandidate = Path.GetFullPath(candidatePath);
            return string.Equals(fullCandidate, fullDir, StringComparison.OrdinalIgnoreCase) ||
                   fullCandidate.StartsWith(fullDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return true;
        }
    }

    private static bool EnsureAssetParentFolders(string assetPath, out string error)
    {
        error = string.Empty;
        var lastSlash = assetPath.LastIndexOf('/');
        if (lastSlash <= 0)
        {
            return true;
        }

        var folderPath = assetPath.Substring(0, lastSlash);
        if (AssetDatabase.IsValidFolder(folderPath))
        {
            return true;
        }

        var parts = folderPath.Split('/');
        var current = parts[0];
        for (var i = 1; i < parts.Length; i++)
        {
            var next = current + "/" + parts[i];
            if (!AssetDatabase.IsValidFolder(next))
            {
                var createdGuid = AssetDatabase.CreateFolder(current, parts[i]);
                if (string.IsNullOrEmpty(createdGuid))
                {
                    error = "Failed to create Unity asset folder: " + next;
                    return false;
                }
            }
            current = next;
        }

        return true;
    }

    private static Dictionary<string, string> ParseCommandLineArgs(string[] rawArgs)
    {
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (rawArgs == null) return dict;
        for (var i = 0; i < rawArgs.Length; i++)
        {
            var token = rawArgs[i];
            if (string.IsNullOrEmpty(token) || !token.StartsWith("-"))
            {
                continue;
            }
            if (i + 1 < rawArgs.Length && !rawArgs[i + 1].StartsWith("-"))
            {
                dict[token] = rawArgs[i + 1];
                i++;
            }
            else
            {
                dict[token] = string.Empty;
            }
        }
        return dict;
    }

    private static string GetArg(Dictionary<string, string> args, string key)
    {
        string value;
        return args.TryGetValue(key, out value) ? value : null;
    }

    // -------------------------------------------------------------------------
    // Internal Execution State & Serializable DTOs (JsonUtility compatible)
    // -------------------------------------------------------------------------

    private sealed class ExecutionContext
    {
        public readonly string ProjectRoot;
        public readonly string InvocationId;
        public readonly JobDescriptorDto Job;

        public ExecutionContext(string projectRoot, string invocationId, JobDescriptorDto job)
        {
            ProjectRoot = projectRoot;
            InvocationId = invocationId;
            Job = job;
        }
    }

    private sealed class ResultBuilder
    {
        public string status = "FAIL";
        public bool succeeded = false;
        public string summary = string.Empty;
        public BuildTargetReportDto[] buildTargetSupport = new BuildTargetReportDto[0];

        private readonly string _operation;
        private readonly string _invocationId;
        private readonly string _projectRoot;
        private readonly List<OutputArtifactDto> _outputs = new List<OutputArtifactDto>();
        private readonly List<string> _warnings = new List<string>();
        private readonly List<string> _errors = new List<string>();

        public ResultBuilder(string operation, string invocationId, string projectRoot)
        {
            _operation = operation;
            _invocationId = invocationId;
            _projectRoot = projectRoot;
        }

        public void AddOutput(OutputArtifactDto artifact)
        {
            _outputs.Add(artifact);
        }

        public void AddWarning(string message)
        {
            if (!string.IsNullOrEmpty(message))
            {
                _warnings.Add(message);
            }
        }

        public void Fail(string message)
        {
            status = "FAIL";
            succeeded = false;
            if (!string.IsNullOrEmpty(message))
            {
                _errors.Add(message);
                if (string.IsNullOrEmpty(summary))
                {
                    summary = message;
                }
            }
        }

        public void Block(string message)
        {
            status = "BLOCKED";
            succeeded = false;
            if (!string.IsNullOrEmpty(message))
            {
                _errors.Add(message);
                if (string.IsNullOrEmpty(summary))
                {
                    summary = message;
                }
            }
        }

        public ResultPayloadDto Build()
        {
            return new ResultPayloadDto
            {
                schemaVersion = ResultSchemaVersion,
                invocationId = _invocationId,
                operation = _operation,
                status = status,
                succeeded = succeeded,
                unityVersion = Application.unityVersion,
                projectPath = _projectRoot,
                completedAtUtc = DateTime.UtcNow.ToString("O"),
                summary = summary,
                buildTargetSupport = buildTargetSupport ?? new BuildTargetReportDto[0],
                outputs = _outputs.ToArray(),
                warnings = _warnings.ToArray(),
                errors = _errors.ToArray()
            };
        }
    }

    [Serializable]
    private sealed class JobDescriptorDto
    {
        public string schemaVersion;
        public string invocationId;
        public string operation;
        public string expectedProjectVersion;
        public VerifyEnvironmentPayloadDto verifyEnvironment;
        public ImportAssetsPayloadDto importAssets;
        public BuildScenePayloadDto buildScene;
        public BuildPrefabsPayloadDto buildPrefabs;
        public BuildAndroidPayloadDto buildAndroid;
        public ExportIosPayloadDto exportIos;
    }

    [Serializable]
    private sealed class BuildAndroidPayloadDto
    {
        public string outputPath;
        public string outputFormat;
        public string[] scenes;
        public bool development;
        public bool allowDebugging;
        public bool allowOverwrite;
        public bool forceDebugSigningOnly;
    }

    [Serializable]
    private sealed class ExportIosPayloadDto
    {
        public string outputDirectory;
        public string[] scenes;
        public bool development;
        public bool allowOverwrite;
    }

    [Serializable]
    private sealed class VerifyEnvironmentPayloadDto
    {
        public string[] requestedBuildTargets;
    }

    [Serializable]
    private sealed class ImportAssetsPayloadDto
    {
        public string[] assetPaths;
        public AssetImportSettingDto[] importSettings;
        public bool forceUpdate;
        public bool saveAssets;
    }

    [Serializable]
    private sealed class AssetImportSettingDto
    {
        public string assetPath;
        public string importer;
        public string textureType;
        public bool hasPixelsPerUnit;
        public float pixelsPerUnit;
        public string compression;
        public string filterMode;
        public bool hasGenerateMipmaps;
        public bool generateMipmaps;
        public string audioLoadType;
    }

    [Serializable]
    private sealed class BuildScenePayloadDto
    {
        public string scenePath;
        public bool allowOverwrite;
        public string setup;
        public SceneNodeDto[] nodes;
    }

    [Serializable]
    private sealed class BuildPrefabsPayloadDto
    {
        public BuildPrefabItemDto[] prefabs;
    }

    [Serializable]
    private sealed class BuildPrefabItemDto
    {
        public string prefabPath;
        public bool allowOverwrite;
        public SceneNodeDto[] nodes;
    }

    [Serializable]
    private sealed class ScriptComponentDto
    {
        public string scriptPath;
        public string typeName;
    }

    [Serializable]
    private sealed class SceneNodeDto
    {
        public string name;
        public int parentIndex;
        public bool active;
        public string tag;
        public string primitiveType;
        public bool hasPosition;
        public Vector3Dto position;
        public bool hasRotationEuler;
        public Vector3Dto rotationEuler;
        public bool hasScale;
        public Vector3Dto scale;
        public string[] components;
        public ScriptComponentDto[] scriptComponents;
    }

    [Serializable]
    private sealed class Vector3Dto
    {
        public float x;
        public float y;
        public float z;
    }

    [Serializable]
    private sealed class BuildTargetReportDto
    {
        public string target;
        public bool supported;
        public string detail;
    }

    [Serializable]
    private sealed class OutputArtifactDto
    {
        public string path;
        public string assetGuid;
        public string action;
        public string metaPath;
    }

    [Serializable]
    private sealed class ResultPayloadDto
    {
        public string schemaVersion;
        public string invocationId;
        public string operation;
        public string status;
        public bool succeeded;
        public string unityVersion;
        public string projectPath;
        public string completedAtUtc;
        public string summary;
        public BuildTargetReportDto[] buildTargetSupport;
        public OutputArtifactDto[] outputs;
        public string[] warnings;
        public string[] errors;
    }
}
#endif
