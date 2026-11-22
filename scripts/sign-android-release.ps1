<#
.SYNOPSIS
  Thin, fail-closed PowerShell wrapper for the authoritative TypeScript Android
  release signing engine (`factory release sign`).

.DESCRIPTION
  This script does NOT implement standalone approval parsing, verified-identity
  evaluation, certificate-role selection, AAB archive sanitization, PKCS#7
  certificate verification, or direct signing tool invocation.

  All release authorization, verified-identity enforcement, artifact integrity
  checks, APK/AAB signing, cryptographic certificate verification, exclusive
  output creation, and atomic PostgreSQL signing-event registration are owned
  exclusively by the Factory CLI (`apps/cli/dist/bin.js release sign`).

  Legacy standalone flags (`-SourceArtifactPath`, `-Format`,
  `-ReleaseApprovalJsonPath`, `-ReleaseChannel`, `-BuildConfiguration`,
  `-ExpectedCertSha256`, `-EnableSigning`, `-AllowUnverifiedLocalIdentity`,
  `-ZipalignPath`, `-ApksignerPath`, `-JarsignerPath`, `-KeytoolPath`,
  `-DryRun`) are intentionally rejected fail-closed with `SIGNING_BLOCKED`.

.EXAMPLE
  $env:FACTORY_RELEASE_SIGNING_ENABLED = "true"
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/sign-android-release.ps1 `
    -Project my-mobile-game `
    -Feature market-stall-interaction `
    -Artifact <artifact-uuid> `
    -Channel closed-beta `
    -Actor release-manager `
    -ConfigPath .\factory.config.yaml
#>
[CmdletBinding()]
param(
  [string]$Project = "",

  [string]$Feature = "",

  [string]$Artifact = "",

  [string]$Channel = "",

  [string]$Actor = "",

  [string]$ConfigPath = "",

  [string]$OutputSignedPath = "",

  [switch]$Json,

  [string]$NodePath = "node",

  # --- Rejected legacy standalone parameters (kept explicit to fail closed cleanly) ---
  [string]$SourceArtifactPath,
  [string]$Format,
  [string]$ReleaseApprovalJsonPath,
  [string]$ReleaseChannel,
  [string]$BuildConfiguration,
  [string]$ExpectedCertSha256,
  [switch]$EnableSigning,
  [switch]$AllowUnverifiedLocalIdentity,
  [string]$ZipalignPath,
  [string]$ApksignerPath,
  [string]$JarsignerPath,
  [string]$KeytoolPath,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-SigningBlocked {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Message
  )
  [Console]::Error.WriteLine("SIGNING_BLOCKED: $Message")
}

function Test-PathHasReparsePoint {
  param(
    [Parameter(Mandatory = $true)]
    [string]$FullPath
  )
  $cursor = [System.IO.Path]::GetFullPath($FullPath)
  while (-not [string]::IsNullOrWhiteSpace($cursor)) {
    if ([System.IO.File]::Exists($cursor) -or [System.IO.Directory]::Exists($cursor)) {
      $attrs = [System.IO.File]::GetAttributes($cursor)
      if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $true
      }
    }
    $parent = [System.IO.Path]::GetDirectoryName($cursor)
    if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cursor) {
      break
    }
    $cursor = $parent
  }
  return $false
}

$legacyFlags = @(
  "SourceArtifactPath",
  "Format",
  "ReleaseApprovalJsonPath",
  "ReleaseChannel",
  "BuildConfiguration",
  "ExpectedCertSha256",
  "EnableSigning",
  "AllowUnverifiedLocalIdentity",
  "ZipalignPath",
  "ApksignerPath",
  "JarsignerPath",
  "KeytoolPath",
  "DryRun"
)

$usedLegacyFlags = New-Object System.Collections.Generic.List[string]
foreach ($flagName in $legacyFlags) {
  if ($PSBoundParameters.ContainsKey($flagName)) {
    $usedLegacyFlags.Add("-$flagName")
  }
}

if ($usedLegacyFlags.Count -gt 0) {
  $flagList = ($usedLegacyFlags.ToArray() -join ", ")
  Write-SigningBlocked (
    "Unsupported legacy standalone signing parameter(s) detected: $flagList. " +
    "Standalone PowerShell signing, local approval JSON evaluation, -AllowUnverifiedLocalIdentity, " +
    "and manual certificate/tool overrides have been removed to enforce a single authoritative " +
    "TypeScript signing engine. Migrate to: " +
    "scripts/sign-android-release.ps1 -Project <key> -Feature <feature-id> -Artifact <artifact-id> " +
    "-Channel <channel> -Actor <human-actor> [-ConfigPath <path>] [-OutputSignedPath <authorized-path>] [-Json] " +
    "(or invoke 'corepack pnpm run factory -- release sign ...' directly with a persisted verified release approval " +
    "and FACTORY_RELEASE_SIGNING_ENABLED=true)."
  )
  exit 2
}

$missingRequired = New-Object System.Collections.Generic.List[string]
if ([string]::IsNullOrWhiteSpace($Project)) { $missingRequired.Add("-Project") }
if ([string]::IsNullOrWhiteSpace($Feature)) { $missingRequired.Add("-Feature") }
if ([string]::IsNullOrWhiteSpace($Artifact)) { $missingRequired.Add("-Artifact") }
if ([string]::IsNullOrWhiteSpace($Channel)) { $missingRequired.Add("-Channel") }
if ([string]::IsNullOrWhiteSpace($Actor)) { $missingRequired.Add("-Actor") }

if ($missingRequired.Count -gt 0) {
  $missingList = ($missingRequired.ToArray() -join ", ")
  Write-SigningBlocked (
    "Missing required parameter(s): $missingList. " +
    "Usage: scripts/sign-android-release.ps1 -Project <key> -Feature <feature-id> " +
    "-Artifact <artifact-id> -Channel <channel> -Actor <human-actor> " +
    "[-ConfigPath <path>] [-OutputSignedPath <authorized-path>] [-Json]."
  )
  exit 2
}

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  Write-SigningBlocked "NodePath must be a non-empty executable path or command name."
  exit 2
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$cliEntrypoint = [System.IO.Path]::GetFullPath((Join-Path $repoRoot "apps\cli\dist\bin.js"))

if (-not $cliEntrypoint.StartsWith($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  Write-SigningBlocked "Resolved Factory CLI entrypoint '$cliEntrypoint' escapes repository root '$repoRoot'."
  exit 2
}

if (-not [System.IO.File]::Exists($cliEntrypoint)) {
  Write-SigningBlocked (
    "Authoritative Factory CLI executable not found at '$cliEntrypoint'. " +
    "Build the workspace first with 'corepack pnpm run build'; standalone PowerShell fallback is forbidden."
  )
  exit 2
}

if (Test-PathHasReparsePoint -FullPath $cliEntrypoint) {
  Write-SigningBlocked "Refusing to execute Factory CLI through a symlink or reparse point ('$cliEntrypoint')."
  exit 2
}

$nodeCommand = Get-Command -Name $NodePath -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $nodeCommand -or [string]::IsNullOrWhiteSpace($nodeCommand.Source)) {
  Write-SigningBlocked "Node.js executable '$NodePath' was not found; cannot invoke authoritative Factory CLI."
  exit 2
}

$cliArgs = New-Object System.Collections.Generic.List[string]
$cliArgs.Add($cliEntrypoint)
$cliArgs.Add("release")
$cliArgs.Add("sign")
$cliArgs.Add("--project")
$cliArgs.Add($Project.Trim())
$cliArgs.Add("--feature")
$cliArgs.Add($Feature.Trim())
$cliArgs.Add("--artifact")
$cliArgs.Add($Artifact.Trim())
$cliArgs.Add("--channel")
$cliArgs.Add($Channel.Trim())
$cliArgs.Add("--actor")
$cliArgs.Add($Actor.Trim())

if (-not [string]::IsNullOrWhiteSpace($ConfigPath)) {
  $cliArgs.Add("--config")
  $cliArgs.Add($ConfigPath.Trim())
}

if (-not [string]::IsNullOrWhiteSpace($OutputSignedPath)) {
  $cliArgs.Add("--output")
  $cliArgs.Add($OutputSignedPath.Trim())
}

if ($Json.IsPresent) {
  $cliArgs.Add("--json")
}

& $nodeCommand.Source @($cliArgs.ToArray())
$exitCode = $LASTEXITCODE
if ($null -eq $exitCode) {
  exit 2
}
exit $exitCode
