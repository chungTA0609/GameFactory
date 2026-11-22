# Internal Android APK/AAB Build Pipeline (FCT-P2-01)

## Overview

The internal Android build pipeline builds debug-signed `.apk` and `.aab` artifacts deterministically via Unity Editor batchmode (`FactoryBuilder.BuildAndroid`) with **0 LLM tokens** and **zero automated gameplay tests** (ADR-01, ADR-04, ADR-08).

## Execution Order

1. **Spec / Revision / Worktree Gate:** Verifies immutable approved `spec_revision` + `snapshot_hash`, isolated worktree slot, and active lease fencing.
2. **Toolchain Doctor (`factory doctor` / `inspectAndroidToolchain`):** Probes Unity Editor, project `ProjectSettings/ProjectVersion.txt`, Unity Android Build Support module, Android SDK (`ANDROID_HOME`/`ANDROID_SDK_ROOT`), Android NDK (`ANDROID_NDK_HOME`), JDK (`JAVA_HOME`/`java`), `adb`, `zipalign`, `apksigner`, `jarsigner`, and `keytool`. Directory existence alone is never treated as authoritative Unity build verification.
3. **Unity Import + Compile Check:** Runs `UnityCliAdapter.runBatchmodeCompile` before player build.
4. **Android Build (`FactoryBuilder.BuildAndroid`):** Runs under a sanitized least-privilege subprocess environment (`unity_execution` profile — zero database, LLM, or release-signing credentials inherited) and explicitly forces `PlayerSettings.Android.useCustomKeystore = false` so Unity builds **never** touch production signing keys (isolated to FCT-P2-03). Because Unity always signs Android outputs with its built-in debug key when `useCustomKeystore = false`, both development builds (`buildConfiguration: "development"`) and non-development release candidates (`buildConfiguration: "release_candidate"`, invoked via CLI `--build-mode release-unsigned` or `--build-mode release-candidate`) are truthfully classified with cryptographic `signingStatus: "debug_internal"`.
5. **Artifact Validation & SHA-256:** Rejects missing, zero-byte, or stale files even if Unity exited `0`; computes SHA-256 and emits build metadata keeping `buildConfiguration` (`development` vs `release_candidate`) strictly separate from `signingStatus: "debug_internal"`, `productionSigned: false`, `published: false`, and `humanReviewCompleted: false`. Only non-development release candidates (`buildConfiguration: "release_candidate"`) may later enter the single authoritative production release-signing workflow (`factory release sign`, or its thin PowerShell wrapper `scripts/sign-android-release.ps1`), where debug signatures are safely stripped/replaced and verified.

## Local Invocation (Windows PowerShell)

```powershell
# Dry-run descriptor verification
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-android.ps1 `
  -UnityProjectPath .\unity `
  -SpecRevision rev-0001 `
  -SnapshotHash <64-hex-sha256> `
  -Format apk `
  -DryRun
```

## Blocker & Failure Classification

- Missing Unity Editor / Android module / invalid project → **`BLOCKED`**
- Compile or `BuildPipeline.BuildPlayer` failure → **`FAIL`** (bounded, redacted `errorSlice` only)
- Exit code `0` with missing, empty, or stale artifact → **`FAIL`**
- Timeout or lease loss → **`FAIL` / `BLOCKED`** per termination cause
