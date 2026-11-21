# Unity-first CLI Adapter & C# Editor Builder (`FCT-P1-03`)

This document describes the deterministic Unity-first CLI adapter (`@game-factory/integration-unity`) and C# Editor Builder (`unity/Assets/Editor/FactoryBuilder.cs`) implemented in **FCT-P1-03**.

## 1. Architecture & Safety Boundaries

- **Zero-LLM Control Plane / Integration (ADR-01):** `@game-factory/integration-unity` contains zero LLM dependencies and performs deterministic local process/file orchestration only.
- **Unity-first & Editor-API-only Serialization (ADR-08):** TypeScript code NEVER writes `.unity`, `.prefab`, or `.meta` YAML directly. Scene creation, prefab creation/updates, and asset imports are executed exclusively inside Unity Editor via `AssetDatabase`, `EditorSceneManager`, and `PrefabUtility`.
- **No Concurrent Unity Processes:** Before every Unity invocation (including read-only probes and batchmode compiles), `UnityCliAdapter` probes for active Unity processes referencing the worktree or Unity project root and fails closed (`BLOCKED`) if any Unity process is active or if process probing is unreliable.
- **Worktree, Lease, and Spec-Approval Isolation:**
  - Read-only `verifyEnvironment` accepts `authorization.mode = "diagnostic_probe"` or `"authorized_task"`.
  - Mutating operations (`importAssets`, `buildScene`, `buildPrefabs`) **require** `authorization.mode = "authorized_task"`, a verified active worktree lease/fencing token (checked both before and after Unity execution via `UnityLeaseAuthorizer`), and a verified approved immutable spec revision & snapshot hash (`UnityApprovedSpecAuthorizer`).
  - `Library/` is never deleted or relocated; symlink/NTFS-junction escapes outside the canonical worktree root are rejected.

## 2. Package & File Layout

| Component | Path | Responsibility |
| --- | --- | --- |
| Shared narrow contracts | `packages/contracts/src/unity-runner.ts` | `ProcessTerminationKind`, job/result schemas (`1.0`), environment/module types, and narrow `UnityAssetImportPort` for future `FCT-P1-04`. |
| TypeScript Unity Runner | `integrations/unity/src/runner/` | `UnityCliAdapter`, project/version/module inspector, strict job-descriptor validator, safe `execFile` (`shell: false`) process runner, bounded secret-redacting diagnostics. |
| C# Editor Builder | `unity/Assets/Editor/FactoryBuilder.cs` | `#if UNITY_EDITOR` static entry points (`VerifyEnvironment`, `ImportAssets`, `BuildScene`, `BuildPrefabs`) with zero external dependencies. |

## 3. Configuration & Discovery

`UnityCliAdapter` does **not** hard-code a Unity version, executable path, license, or Android SDK path.

| Setting | Source | Behavior |
| --- | --- | --- |
| `unityExecutablePath` | `UnityCliAdapterConfig` / `unity.executablePath` / `UNITY_EXECUTABLE_PATH` | Required to launch Unity. Missing or non-regular file yields `BLOCKED` (`UNITY_EXECUTABLE_NOT_CONFIGURED` / `UNITY_EXECUTABLE_NOT_FOUND` / `UNITY_EXECUTABLE_INVALID`). |
| `expectedEditorVersion` | `UnityCliAdapterConfig` / `unity.editorVersion` / `ProjectSettings/ProjectVersion.txt` | Strictly matched against `ProjectVersion.txt`, executable path hints (when present), and runtime `Application.unityVersion`. Mismatches return `BLOCKED` (`UNITY_VERSION_MISMATCH`); silent upgrades/downgrades are forbidden. |
| `unityProjectPath` | Relative subdirectory (e.g. `"unity"`) or worktree root (`""` / `"."`) | Resolved canonically inside `worktreePath`; requires regular `Assets/` directory and valid `ProjectSettings/ProjectVersion.txt`. |
| `logDirectory` | `UnityCliAdapterConfig.logDirectory` or `os.tmpdir()` | Holds per-invocation temp directory `factory-unity-job-<uuid>/` (`job.json`, `result.json`, `editor.log`) strictly outside `Assets/` and `Library/`. |

### Verification Evidence Separation

`inspectUnityEnvironment()` never reports `PASS` statically because real Unity batchmode execution has not occurred. It explicitly separates:

1. **Executable availability** (`executableAvailable`)
2. **Version verification** (`not_verified` | `path_hint_matches` | `verified_by_editor_api` | `mismatch`)
3. **Batchmode launch verification** (`launchVerified`: `false` statically; `true` only after real Unity exit `0` + verified `invocationId` result file)
4. **Build target module status** (`installed_unverified_by_editor` from `PlaybackEngines/AndroidPlayer` on disk vs. `verified_by_editor_api` from `BuildPipeline.IsBuildTargetSupported` inside `FactoryBuilder.VerifyEnvironment` vs. `unavailable` / `not_verified`).

## 4. Invocation Contract

All Unity invocations use `execFile` with `shell: false` and explicit argument arrays:

```text
Unity.exe
  -batchmode
  -quit
  [-nographics]
  -projectPath <canonicalUnityProjectRoot>
  -executeMethod FactoryBuilder.<AllowlistedMethod>
  -logFile <tempDir>/editor.log
  -factoryJobFile <tempDir>/job.json
  -factoryResultFile <tempDir>/result.json
  -factoryInvocationId <uuid>
```

### Allowlisted `-executeMethod` Operations

Arbitrary `-executeMethod` values are forbidden. Only four operations are permitted:

| Operation | C# Entry Point | Authorization Mode | Unity Editor APIs Used |
| --- | --- | --- | --- |
| `verify_environment` | `FactoryBuilder.VerifyEnvironment` | `diagnostic_probe` or `authorized_task` | `Application.unityVersion`, `BuildPipeline.IsBuildTargetSupported` |
| `import_assets` | `FactoryBuilder.ImportAssets` | `authorized_task` only | `AssetDatabase.ImportAsset`, `AssetDatabase.AssetPathToGUID`, `AssetDatabase.Refresh`, `AssetDatabase.SaveAssets` |
| `build_scene` | `FactoryBuilder.BuildScene` | `authorized_task` only | `EditorSceneManager.NewScene`, `EditorSceneManager.SaveScene`, `AssetDatabase.CreateFolder`, `AssetDatabase.Refresh` |
| `build_prefabs` | `FactoryBuilder.BuildPrefabs` | `authorized_task` only | `PrefabUtility.SaveAsPrefabAsset`, `Object.DestroyImmediate`, `AssetDatabase.CreateFolder`, `AssetDatabase.Refresh` |

### Job Descriptor & Completion Marker Verification

- Every invocation creates a unique UUID `invocationId` and isolated temporary `job.json` + `result.json` paths outside `Assets/`.
- Scene/prefab hierarchies are flattened into a parent-indexed `nodes` array (`parentIndex: -1` for roots) so Unity's built-in `JsonUtility` deserializes cleanly without recursive-type depth warnings.
- Exit code `0` alone is **never** accepted as `PASS` for `-executeMethod` runs: `result.json` must exist, parse as schema `"1.0"`, match the exact `invocationId` and `operation`, report `status: "PASS"` with `succeeded: true`, and report a compatible `unityVersion`.
- Trusted Unity provenance receipts (`UnityProvenanceReceiptRecorder` / `TrustedUnityProvenanceAuthority`) are issued **only** after verified exit `0`, verified `result.json`, post-execution lease verification, and canonical regular-file verification of `.unity`/`.prefab`/`.meta` outputs on disk.

## 5. Roslyn & Static Check Integration

`UnityCliAdapter.createStaticCheckCompileHook()` returns a `UnityStaticCheckCompileHook` structurally compatible with `StaticCheckRunner`'s `UnityBatchmodeCompileHook` (`packages/core/src/static-checks/`).

Mandatory `FCT-P0-12` stage order is preserved without duplication:
1. `scope_diff_guardrails` (`FCT-P0-08`)
2. `roslyn_precheck` (`dotnet build` across all owning `.csproj` files; `PARTIAL`/`NOT_APPLICABLE` never yields false `PASS`)
3. `unity_batchmode_compile` (authoritative Unity `-batchmode -quit` execution via `UnityCliAdapter`)

## 6. Status & Error Semantics

| Status | Meaning |
| --- | --- |
| `PASS` | Real Unity Editor executed, exited `0`, and (for builder operations) produced a verified matching `invocationId` result payload with `succeeded: true`. |
| `FAIL` | Unity exited non-zero, terminated by signal, failed to produce a valid matching result file, failed a Unity API/GUID/import/save check, or failed provenance verification. |
| `BLOCKED` | Missing/invalid Unity executable or project, version mismatch, missing `FactoryBuilder.cs`, active concurrent Unity process or unreliable process probe, missing/invalid lease or spec approval, overwrite blocked (`allowOverwrite !== true`), timeout, or `AbortSignal` cancellation. |
| `NOT_VERIFIED` | Static inspection found no hard blockers, but real Unity Editor execution has not yet been performed. |

Process termination classification reuses the shared `ProcessTerminationKind` vocabulary (`succeeded`, `non_zero_exit`, `timed_out`, `aborted`, `spawn_failed`, `signal_terminated`). Bounded diagnostics strictly cap UTF-8 bytes (default `8 KiB`), redact secrets, and omit raw `Editor.log` (`rawLogOmitted: true`).

## 7. Known Environment Limitations

- `DefaultWindowsUnityProcessDetector` uses Windows PowerShell CIM (`Get-CimInstance Win32_Process`) and fails closed on non-Windows platforms unless a platform-specific `UnityActiveProcessDetector` is injected.
- Compiling `unity/Assets/Editor/FactoryBuilder.cs` against Unity Editor assemblies and executing live batchmode operations require a local Unity Editor installation matching the target Unity project's `ProjectSettings/ProjectVersion.txt`; hosts without Unity Editor installed will truthfully report `BLOCKED` / `NOT_VERIFIED`.
- `FCT-P1-04` (external asset downloading, generation, caching, and task scheduling) is intentionally not implemented here; only the narrow `UnityAssetImportPort` boundary is exposed for importing pre-existing raw assets.
