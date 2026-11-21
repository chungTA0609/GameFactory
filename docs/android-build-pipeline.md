# Internal Android APK/AAB Build Pipeline (FCT-P2-01)

## Overview

The internal Android build pipeline builds debug-signed `.apk` and `.aab` artifacts deterministically via Unity Editor batchmode (`FactoryBuilder.BuildAndroid`) with **0 LLM tokens** and **zero automated gameplay tests** (ADR-01, ADR-04, ADR-08).

## Execution Order

1. **Spec / Revision / Worktree Gate:** Verifies immutable approved `spec_revision` + `snapshot_hash`, isolated worktree slot, and active lease fencing.
2. **Toolchain Doctor (`factory doctor` / `inspectAndroidToolchain`):** Probes Unity Editor, project `ProjectSettings/ProjectVersion.txt`, Unity Android Build Support module, Android SDK (`ANDROID_HOME`/`ANDROID_SDK_ROOT`), Android NDK (`ANDROID_NDK_HOME`), JDK (`JAVA_HOME`/`java`), `adb`, `apksigner`, and `jarsigner`. Directory existence alone is never treated as authoritative Unity build verification.
3. **Unity Import + Compile Check:** Runs `UnityCliAdapter.runBatchmodeCompile` before player build.
4. **Android Build (`FactoryBuilder.BuildAndroid`):** Explicitly forces `PlayerSettings.Android.useCustomKeystore = false` so internal builds **never** touch production signing keys (isolated to FCT-P2-03).
5. **Artifact Validation & SHA-256:** Rejects missing, zero-byte, or stale files even if Unity exited `0`; computes SHA-256 and emits build metadata (`signingStatus: "debug_internal"`, `productionSigned: false`, `published: false`, `humanReviewCompleted: false`).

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
