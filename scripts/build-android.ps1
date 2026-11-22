<#
.SYNOPSIS
  Deterministic Internal Android APK/AAB Build Script (FCT-P2-01).
  Builds Android artifacts through Unity batchmode (`FactoryBuilder.BuildAndroid`) with
  `PlayerSettings.Android.useCustomKeystore = false` (Unity signs with its built-in debug key ->
  `signingStatus = "debug_internal"`). Keeps `buildConfiguration` (`development` vs `release_candidate`)
  strictly separate from cryptographic `signingStatus`.
  NEVER performs production release signing (FCT-P2-03) and NEVER auto-publishes.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$UnityProjectPath,

  [Parameter(Mandatory = $true)]
  [string]$SpecRevision,

  [Parameter(Mandatory = $true)]
  [string]$SnapshotHash,

  [string]$UnityExecutablePath = $env:UNITY_EXECUTABLE_PATH,

  [ValidateSet("apk", "aab")]
  [string]$Format = "apk",

  [string]$OutputDirectory = ".\artifacts\android-internal",

  [string]$OutputFilename = "",

  [switch]$Development = $true,

  [switch]$AllowOverwrite,

  [int]$TimeoutSeconds = 900,

  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Refuse mutable revision aliases (ADR-11 / P0-03).
$forbiddenAliases = @("latest", "head", "current", "main", "master", "default", "draft", "wip", "unapproved")
if ($forbiddenAliases -contains $SpecRevision.Trim().ToLowerInvariant()) {
  Write-Error "BLOCKED: Mutable spec revision alias '$SpecRevision' is forbidden. Provide an exact immutable approved revision ID."
  exit 2
}

if ($SnapshotHash -notmatch "^[a-f0-9]{64}$") {
  Write-Error "BLOCKED: SnapshotHash must be a 64-character lowercase SHA-256 hex string."
  exit 2
}

if ([string]::IsNullOrWhiteSpace($UnityExecutablePath) -or -not (Test-Path -LiteralPath $UnityExecutablePath -PathType Leaf)) {
  Write-Error "BLOCKED: Unity Editor executable not found. Set -UnityExecutablePath or UNITY_EXECUTABLE_PATH."
  exit 2
}

$resolvedProject = (Resolve-Path -LiteralPath $UnityProjectPath -ErrorAction SilentlyContinue)
if ($null -eq $resolvedProject -or -not (Test-Path -LiteralPath (Join-Path $resolvedProject.Path "ProjectSettings\ProjectVersion.txt") -PathType Leaf)) {
  Write-Error "BLOCKED: Invalid Unity project path '$UnityProjectPath' (missing ProjectSettings/ProjectVersion.txt)."
  exit 2
}

$ext = if ($Format -eq "aab") { ".aab" } else { ".apk" }
if ([string]::IsNullOrWhiteSpace($OutputFilename)) {
  $safeRev = ($SpecRevision -replace "[^A-Za-z0-9._-]", "_")
  $OutputFilename = "internal-$safeRev$ext"
}
if (-not $OutputFilename.ToLowerInvariant().EndsWith($ext)) {
  Write-Error "FAIL: OutputFilename '$OutputFilename' must end with '$ext'."
  exit 1
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$resolvedOutputDir = (Resolve-Path -LiteralPath $OutputDirectory).Path
$outputPath = Join-Path $resolvedOutputDir $OutputFilename
$invocationId = [guid]::NewGuid().ToString("D")
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) "gamefactory-android-$invocationId"
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

$jobFile = Join-Path $tempRoot "job.json"
$resultFile = Join-Path $tempRoot "result.json"
$logFile = Join-Path $tempRoot "unity-android-build.log"

$versionRaw = Get-Content -LiteralPath (Join-Path $resolvedProject.Path "ProjectSettings\ProjectVersion.txt") -Raw
$expectedVersion = ""
if ($versionRaw -match "m_EditorVersion:\s*(\S+)") {
  $expectedVersion = $Matches[1]
}

$buildConfiguration = if ([bool]$Development) { "development" } else { "release_candidate" }

$jobPayload = @{
  schemaVersion = "1.0"
  invocationId = $invocationId
  operation = "build_android"
  expectedProjectVersion = $expectedVersion
  buildAndroid = @{
    outputPath = $outputPath
    outputFormat = $Format
    scenes = @()
    development = [bool]$Development
    allowDebugging = $false
    allowOverwrite = [bool]$AllowOverwrite
    forceDebugSigningOnly = $true
  }
}

$jobPayload | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $jobFile -Encoding UTF8

if ($DryRun) {
  Write-Output (@{
    status = "NOT_VERIFIED"
    dryRun = $true
    buildConfiguration = $buildConfiguration
    signingStatus = "debug_internal"
    productionSigned = $false
    published = $false
    specRevision = $SpecRevision
    snapshotHash = $SnapshotHash
    unityExecutable = $UnityExecutablePath
    unityProject = $resolvedProject.Path
    expectedUnityVersion = $expectedVersion
    outputPath = $outputPath
    jobFile = $jobFile
  } | ConvertTo-Json -Depth 4)
  exit 0
}

$unityArgs = @(
  "-batchmode",
  "-quit",
  "-nographics",
  "-projectPath", $resolvedProject.Path,
  "-executeMethod", "FactoryBuilder.BuildAndroid",
  "-factoryInvocationId", $invocationId,
  "-factoryJobFile", $jobFile,
  "-factoryResultFile", $resultFile,
  "-logFile", $logFile
)

$buildStart = Get-Date
$proc = Start-Process -FilePath $UnityExecutablePath -ArgumentList $unityArgs -PassThru -NoNewWindow
if (-not $proc.WaitForExit($TimeoutSeconds * 1000)) {
  try { $proc.Kill() } catch {}
  Write-Error "FAIL: Unity Android build timed out after $TimeoutSeconds seconds."
  exit 1
}

if ($proc.ExitCode -ne 0) {
  Write-Error "FAIL: Unity FactoryBuilder.BuildAndroid exited with code $($proc.ExitCode). Inspect bounded log excerpt in $logFile."
  exit $proc.ExitCode
}

if (-not (Test-Path -LiteralPath $resultFile -PathType Leaf)) {
  Write-Error "FAIL: Unity exited 0 but did not emit FactoryBuilder result file '$resultFile'."
  exit 1
}

$resultJson = Get-Content -LiteralPath $resultFile -Raw | ConvertFrom-Json
if ($resultJson.invocationId -ne $invocationId -or -not $resultJson.succeeded -or $resultJson.status -ne "PASS") {
  Write-Error "FAIL: FactoryBuilder result verification failed (status=$($resultJson.status), summary=$($resultJson.summary))."
  exit 1
}

if (-not (Test-Path -LiteralPath $outputPath -PathType Leaf)) {
  Write-Error "FAIL: Unity reported PASS, but output artifact is missing at '$outputPath'."
  exit 1
}

$fileInfo = Get-Item -LiteralPath $outputPath
if ($fileInfo.Length -le 0 -or $fileInfo.LastWriteTime -lt $buildStart.AddSeconds(-2)) {
  Write-Error "FAIL: Output artifact at '$outputPath' is empty or stale."
  exit 1
}

$sha256 = (Get-FileHash -LiteralPath $outputPath -Algorithm SHA256).Hash.ToLowerInvariant()
$metaPath = "$outputPath.metadata.json"
$metadata = @{
  schemaVersion = "1.0"
  status = "PASS"
  specRevision = $SpecRevision
  snapshotHash = $SnapshotHash
  unityVersion = $resultJson.unityVersion
  outputFormat = $Format
  buildConfiguration = $buildConfiguration
  outputPath = $outputPath
  byteLength = $fileInfo.Length
  sha256 = $sha256
  signingStatus = "debug_internal"
  productionSigned = $false
  published = $false
  humanReviewCompleted = $false
  builtAtUtc = (Get-Date).ToUniversalTime().ToString("O")
}
$metadata | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metaPath -Encoding UTF8
Write-Output ($metadata | ConvertTo-Json -Depth 4)
exit 0
