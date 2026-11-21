<#
.SYNOPSIS
  Approval-Gated Production Android Release Signing Script (FCT-P2-03).
  Requires an explicit human release approval JSON bound to the exact artifact SHA-256.
  Uses apksigner for APK and jarsigner for AAB, reads passwords strictly from environment variables
  (never CLI arguments or logs), verifies signature after signing, and NEVER auto-publishes.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$SourceArtifactPath,

  [Parameter(Mandatory = $true)]
  [string]$OutputSignedPath,

  [Parameter(Mandatory = $true)]
  [ValidateSet("apk", "aab")]
  [string]$Format,

  [Parameter(Mandatory = $true)]
  [string]$ReleaseApprovalJsonPath,

  [Parameter(Mandatory = $true)]
  [string]$ReleaseChannel,

  [switch]$EnableSigning,

  [switch]$AllowUnverifiedLocalIdentity,

  [string]$ApksignerPath = "apksigner",

  [string]$JarsignerPath = "jarsigner",

  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $EnableSigning) {
  Write-Error "BLOCKED: Production signing is disabled by default. Pass -EnableSigning only after verifying explicit human release approval."
  exit 2
}

if (-not (Test-Path -LiteralPath $SourceArtifactPath -PathType Leaf)) {
  Write-Error "BLOCKED: Source artifact not found at '$SourceArtifactPath'."
  exit 2
}

if (-not (Test-Path -LiteralPath $ReleaseApprovalJsonPath -PathType Leaf)) {
  Write-Error "BLOCKED: Release approval record JSON not found at '$ReleaseApprovalJsonPath'."
  exit 2
}

$actualSha256 = (Get-FileHash -LiteralPath $SourceArtifactPath -Algorithm SHA256).Hash.ToLowerInvariant()
$approval = Get-Content -LiteralPath $ReleaseApprovalJsonPath -Raw | ConvertFrom-Json

if ($approval.decision -ne "approved") {
  Write-Error "BLOCKED: Release approval decision is '$($approval.decision)', not 'approved'."
  exit 2
}

$forbiddenActors = @("ai", "llm", "bot", "agent", "codex", "antigravity", "system", "auto")
if ([string]::IsNullOrWhiteSpace($approval.actor) -or ($forbiddenActors -contains $approval.actor.Trim().ToLowerInvariant())) {
  Write-Error "BLOCKED: Release approval actor '$($approval.actor)' is not a valid human identity."
  exit 2
}

if (-not $AllowUnverifiedLocalIdentity -and $approval.identityAssuranceLevel -eq "trusted_local_cli_unauthenticated") {
  Write-Error "BLOCKED: Release approval uses unauthenticated local CLI identity; verified CI OIDC or signed approver identity is required for production signing."
  exit 2
}

if ($approval.artifactSha256.ToLowerInvariant() -ne $actualSha256) {
  Write-Error "BLOCKED: Artifact SHA-256 mismatch! Approval bound to '$($approval.artifactSha256)' but source artifact is '$actualSha256'."
  exit 2
}

if ($approval.releaseChannel -ne $ReleaseChannel) {
  Write-Error "BLOCKED: Release channel mismatch (approved='$($approval.releaseChannel)', requested='$ReleaseChannel')."
  exit 2
}

$ksPath = $env:FACTORY_ANDROID_KEYSTORE_PATH
$ksPass = $env:FACTORY_ANDROID_KEYSTORE_PASSWORD
$keyAlias = $env:FACTORY_ANDROID_KEY_ALIAS
$keyPass = $env:FACTORY_ANDROID_KEY_PASSWORD

if ([string]::IsNullOrWhiteSpace($ksPath) -or [string]::IsNullOrWhiteSpace($ksPass) -or [string]::IsNullOrWhiteSpace($keyAlias) -or [string]::IsNullOrWhiteSpace($keyPass)) {
  Write-Error "BLOCKED: Missing Android signing secret environment variables (FACTORY_ANDROID_KEYSTORE_PATH, FACTORY_ANDROID_KEYSTORE_PASSWORD, FACTORY_ANDROID_KEY_ALIAS, FACTORY_ANDROID_KEY_PASSWORD)."
  exit 2
}

if (-not (Test-Path -LiteralPath $ksPath -PathType Leaf)) {
  Write-Error "BLOCKED: Configured Android keystore file does not exist."
  exit 2
}

if ($DryRun) {
  Write-Output (@{
    status = "NOT_VERIFIED"
    dryRun = $true
    releaseApprovalId = $approval.id
    releaseChannel = $ReleaseChannel
    format = $Format
    signingTool = if ($Format -eq "apk") { "apksigner" } else { "jarsigner" }
    sourceArtifactSha256 = $actualSha256
    published = $false
    publishAuthorizationRequired = $true
  } | ConvertTo-Json -Depth 4)
  exit 0
}

$outDir = Split-Path -Parent $OutputSignedPath
if (-not [string]::IsNullOrWhiteSpace($outDir)) {
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

if ($Format -eq "apk") {
  & $ApksignerPath sign --ks $ksPath --ks-key-alias $keyAlias --ks-pass env:FACTORY_ANDROID_KEYSTORE_PASSWORD --key-pass env:FACTORY_ANDROID_KEY_PASSWORD --out $OutputSignedPath $SourceArtifactPath
  if ($LASTEXITCODE -ne 0) {
    Write-Error "FAIL: apksigner sign failed with exit code $LASTEXITCODE."
    exit 1
  }
  & $ApksignerPath verify --verbose $OutputSignedPath
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $OutputSignedPath -Force -ErrorAction SilentlyContinue
    Write-Error "FAIL: apksigner verify failed with exit code $LASTEXITCODE."
    exit 1
  }
} else {
  Copy-Item -LiteralPath $SourceArtifactPath -Destination $OutputSignedPath -Force
  & $JarsignerPath -sigalg SHA256withRSA -digestalg SHA-256 -keystore $ksPath -storepass:env FACTORY_ANDROID_KEYSTORE_PASSWORD -keypass:env FACTORY_ANDROID_KEY_PASSWORD $OutputSignedPath $keyAlias
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $OutputSignedPath -Force -ErrorAction SilentlyContinue
    Write-Error "FAIL: jarsigner failed for AAB with exit code $LASTEXITCODE."
    exit 1
  }
  & $JarsignerPath -verify -strict $OutputSignedPath
  if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $OutputSignedPath -Force -ErrorAction SilentlyContinue
    Write-Error "FAIL: jarsigner -verify failed for signed AAB with exit code $LASTEXITCODE."
    exit 1
  }
}

$signedSha256 = (Get-FileHash -LiteralPath $OutputSignedPath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Output (@{
  status = "PASS"
  releaseApprovalId = $approval.id
  releaseChannel = $ReleaseChannel
  format = $Format
  signingTool = if ($Format -eq "apk") { "apksigner" } else { "jarsigner" }
  sourceArtifactSha256 = $actualSha256
  signedArtifactPath = $OutputSignedPath
  signedArtifactSha256 = $signedSha256
  signatureVerified = $true
  published = $false
  publishAuthorizationRequired = $true
  completedAtUtc = (Get-Date).ToUniversalTime().ToString("O")
} | ConvertTo-Json -Depth 4)
exit 0
