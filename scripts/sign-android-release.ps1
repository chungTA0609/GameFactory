<#
.SYNOPSIS
  Approval-Gated Production Android Release Signing Script (FCT-P2-03 / V3R-001).
  Requires an explicit human release approval JSON bound to the exact artifact SHA-256,
  rejects development builds, aligns APKs with zipalign BEFORE apksigner sign, strips
  existing debug JAR signatures before AAB jarsigner re-signing, verifies the final signer
  X.509 certificate SHA-256 fingerprint against an independently configured certificate
  reference, reads passwords strictly from environment variables (never CLI args or logs),
  preserves source artifact immutability, and NEVER auto-publishes.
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

  [string]$BuildConfiguration = "",

  [string]$ExpectedCertSha256 = "",

  [switch]$EnableSigning,

  [switch]$AllowUnverifiedLocalIdentity,

  [string]$ZipalignPath = "zipalign",

  [string]$ApksignerPath = "apksigner",

  [string]$JarsignerPath = "jarsigner",

  [string]$KeytoolPath = "keytool",

  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Normalize-CertSha256 {
  param([string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value)) {
    return $null
  }
  $cleaned = ($Value -replace "[:\s-]", "").ToLowerInvariant()
  if ($cleaned -notmatch "^[0-9a-f]{64}$") {
    return $null
  }
  return $cleaned
}

function Sanitize-JarManifestText {
  param([string]$ManifestText)
  $normalized = $ManifestText -replace "`r`n", "`n" -replace "`r", "`n"
  $lines = $normalized -split "`n"
  $unfolded = New-Object System.Collections.Generic.List[string]
  foreach ($line in $lines) {
    if ($line.StartsWith(" ") -and $unfolded.Count -gt 0) {
      $lastIdx = $unfolded.Count - 1
      $unfolded[$lastIdx] = $unfolded[$lastIdx] + $line.Substring(1)
    } else {
      $unfolded.Add($line)
    }
  }

  $mainAttributes = New-Object System.Collections.Generic.List[string]
  $hasManifestVersion = $false
  foreach ($line in $unfolded) {
    if ([string]::IsNullOrWhiteSpace($line)) {
      break
    }
    $colonIdx = $line.IndexOf(":")
    if ($colonIdx -le 0) {
      continue
    }
    $headerName = $line.Substring(0, $colonIdx).Trim()
    $headerLower = $headerName.ToLowerInvariant()
    if ($headerLower.EndsWith("-digest") -or $headerLower.EndsWith("-digest-manifest") -or $headerLower -eq "digest-algorithms") {
      continue
    }
    if ($headerLower -eq "manifest-version") {
      $hasManifestVersion = $true
    }
    $mainAttributes.Add($line)
  }

  if (-not $hasManifestVersion) {
    $mainAttributes.Insert(0, "Manifest-Version: 1.0")
  }

  $sb = New-Object System.Text.StringBuilder
  foreach ($attr in $mainAttributes) {
    [void]$sb.Append($attr)
    [void]$sb.Append("`r`n")
  }
  [void]$sb.Append("`r`n")
  return $sb.ToString()
}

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

$resolvedSourcePath = [System.IO.Path]::GetFullPath($SourceArtifactPath)
$resolvedOutputPath = [System.IO.Path]::GetFullPath($OutputSignedPath)
if ($resolvedSourcePath.Equals($resolvedOutputPath, [System.StringComparison]::OrdinalIgnoreCase)) {
  Write-Error "BLOCKED: OutputSignedPath must not equal SourceArtifactPath; source artifacts are immutable."
  exit 2
}
if (Test-Path -LiteralPath $resolvedOutputPath) {
  Write-Error "BLOCKED: OutputSignedPath '$resolvedOutputPath' already exists; overwriting existing artifact outputs is forbidden."
  exit 2
}

$actualSha256 = (Get-FileHash -LiteralPath $resolvedSourcePath -Algorithm SHA256).Hash.ToLowerInvariant()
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

$approvalBuildConfig = ""
if ($approval.PSObject.Properties.Match("buildConfiguration").Count -gt 0 -and $null -ne $approval.buildConfiguration) {
  $approvalBuildConfig = [string]$approval.buildConfiguration
}
$effectiveBuildConfig = if (-not [string]::IsNullOrWhiteSpace($BuildConfiguration)) {
  $BuildConfiguration.Trim().ToLowerInvariant()
} else {
  $approvalBuildConfig.Trim().ToLowerInvariant()
}
if (-not [string]::IsNullOrWhiteSpace($BuildConfiguration) -and -not [string]::IsNullOrWhiteSpace($approvalBuildConfig)) {
  if ($BuildConfiguration.Trim().ToLowerInvariant() -ne $approvalBuildConfig.Trim().ToLowerInvariant()) {
    Write-Error "BLOCKED: BuildConfiguration mismatch between CLI ('$BuildConfiguration') and approval metadata ('$approvalBuildConfig')."
    exit 2
  }
}
$eligibleBuildConfigs = @("release", "release_candidate", "release_unsigned")
if ([string]::IsNullOrWhiteSpace($effectiveBuildConfig) -or ($eligibleBuildConfigs -notcontains $effectiveBuildConfig)) {
  Write-Error "BLOCKED: Artifact buildConfiguration '$effectiveBuildConfig' is NOT eligible for production signing (development/unknown builds are forbidden)."
  exit 2
}

$signingKeyRole = if ($Format -eq "aab") { "google_play_upload" } else { "direct_release" }
$rawExpectedCert = $ExpectedCertSha256
if ([string]::IsNullOrWhiteSpace($rawExpectedCert)) {
  if ($Format -eq "aab") {
    $rawExpectedCert = $env:FACTORY_ANDROID_UPLOAD_CERT_SHA256
    if ([string]::IsNullOrWhiteSpace($rawExpectedCert)) {
      $rawExpectedCert = $env:FACTORY_ANDROID_RELEASE_CERT_SHA256
    }
  } else {
    $rawExpectedCert = $env:FACTORY_ANDROID_RELEASE_CERT_SHA256
    if ([string]::IsNullOrWhiteSpace($rawExpectedCert)) {
      $rawExpectedCert = $env:FACTORY_ANDROID_UPLOAD_CERT_SHA256
    }
  }
}
$normalizedExpectedCert = Normalize-CertSha256 -Value $rawExpectedCert
if ($null -eq $normalizedExpectedCert) {
  Write-Error "BLOCKED: Missing or invalid expected signer certificate SHA-256 fingerprint. Provide -ExpectedCertSha256 or configure FACTORY_ANDROID_UPLOAD_CERT_SHA256 / FACTORY_ANDROID_RELEASE_CERT_SHA256."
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
    buildConfiguration = $effectiveBuildConfig
    signingKeyRole = $signingKeyRole
    expectedCertSha256 = $normalizedExpectedCert
    signingTool = if ($Format -eq "apk") { "apksigner" } else { "jarsigner" }
    alignmentTool = if ($Format -eq "apk") { "zipalign" } else { $null }
    sourceArtifactSha256 = $actualSha256
    published = $false
    publishAuthorizationRequired = $true
  } | ConvertTo-Json -Depth 4)
  exit 0
}

$invocationId = [guid]::NewGuid().ToString("D")
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) "gamefactory-sign-$invocationId"
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

try {
  $stagedSignedPath = ""

  if ($Format -eq "apk") {
    $workingSourceApk = Join-Path $tempRoot "source.apk"
    $alignedApk = Join-Path $tempRoot "aligned.apk"
    $stagedSignedPath = Join-Path $tempRoot "signed.apk"
    Copy-Item -LiteralPath $resolvedSourcePath -Destination $workingSourceApk -Force

    # Android signing order: zipalign MUST run BEFORE apksigner sign, never afterward.
    & $ZipalignPath -p -f 4 $workingSourceApk $alignedApk
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: zipalign alignment failed with exit code $LASTEXITCODE."
      exit 1
    }
    & $ZipalignPath -c -v -p 4 $alignedApk | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: zipalign verification (-c) failed with exit code $LASTEXITCODE."
      exit 1
    }

    & $ApksignerPath sign --ks $ksPath --ks-key-alias $keyAlias --ks-pass env:FACTORY_ANDROID_KEYSTORE_PASSWORD --key-pass env:FACTORY_ANDROID_KEY_PASSWORD --out $stagedSignedPath $alignedApk
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: apksigner sign failed with exit code $LASTEXITCODE."
      exit 1
    }

    $verifyLines = & $ApksignerPath verify --verbose --print-certs $stagedSignedPath 2>&1
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: apksigner verify failed with exit code $LASTEXITCODE."
      exit 1
    }
    $verifyText = ($verifyLines | ForEach-Object { [string]$_ }) -join "`n"
    if ($verifyText -notmatch "(?i)\bVerifies\b") {
      Write-Error "FAIL: apksigner verify output did not confirm verification."
      exit 1
    }

    $signerMatches = [regex]::Matches($verifyText, "(?im)^Signer\s+#(\d+)\s+certificate\s+SHA-256\s+digest:\s*([0-9a-fA-F:]+)\s*$")
    if ($signerMatches.Count -ne 1) {
      Write-Error "FAIL: Expected exactly 1 APK signer certificate, found $($signerMatches.Count)."
      exit 1
    }
    $observedCertSha256 = Normalize-CertSha256 -Value $signerMatches[0].Groups[2].Value
    if ($observedCertSha256 -ne $normalizedExpectedCert) {
      Write-Error "FAIL: Signed APK certificate SHA-256 '$observedCertSha256' does not match expected '$normalizedExpectedCert'."
      exit 1
    }
    if ($verifyText -match "(?im)^Signer\s+#\d+\s+certificate\s+DN:.*CN=Android Debug") {
      Write-Error "FAIL: Signed APK still reports an Android Debug signer."
      exit 1
    }
  } else {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem

    $sanitizedAab = Join-Path $tempRoot "sanitized.aab"
    $stagedSignedPath = $sanitizedAab

    $srcArchive = [System.IO.Compression.ZipFile]::OpenRead($resolvedSourcePath)
    try {
      $seenEntries = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::Ordinal)
      $sigBases = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::OrdinalIgnoreCase)

      foreach ($entry in $srcArchive.Entries) {
        $name = $entry.FullName
        if ([string]::IsNullOrEmpty($name) -or $name.StartsWith("/") -or $name.StartsWith("\") -or $name.Contains("\") -or ($name -match "^[A-Za-z]:")) {
          Write-Error "BLOCKED: Unsafe AAB entry path '$name'."
          exit 2
        }
        foreach ($seg in ($name -split "/")) {
          if ($seg -eq ".." -or $seg -eq ".") {
            Write-Error "BLOCKED: Path traversal entry '$name' in AAB."
            exit 2
          }
        }
        if (-not $seenEntries.Add($name)) {
          Write-Error "BLOCKED: Duplicate ZIP entry '$name' in AAB."
          exit 2
        }
        if ($name -match "^META-INF/([^/]+)\.(SF|RSA|DSA|EC)$") {
          [void]$sigBases.Add($Matches[1].ToUpperInvariant())
        } elseif ($name -match "^META-INF/(SIG-[^/]+)$") {
          [void]$sigBases.Add($Matches[1].ToUpperInvariant())
        }
      }

      if ($sigBases.Count -gt 1) {
        Write-Error "BLOCKED: Source AAB contains $($sigBases.Count) distinct signature sets; multi-signed AAB re-signing is blocked."
        exit 2
      }

      $dstStream = [System.IO.File]::Open($sanitizedAab, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
      try {
        $dstArchive = New-Object System.IO.Compression.ZipArchive($dstStream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
        try {
          foreach ($entry in $srcArchive.Entries) {
            $name = $entry.FullName
            if ($name -match "^META-INF/[^/]+\.(SF|RSA|DSA|EC)$" -or $name -match "^META-INF/SIG-[^/]+$") {
              continue
            }
            if ($name.Equals("META-INF/MANIFEST.MF", [System.StringComparison]::OrdinalIgnoreCase)) {
              $reader = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
              try {
                $manifestContent = $reader.ReadToEnd()
              } finally {
                $reader.Dispose()
              }
              $cleanManifest = Sanitize-JarManifestText -ManifestText $manifestContent
              $newEntry = $dstArchive.CreateEntry("META-INF/MANIFEST.MF", [System.IO.Compression.CompressionLevel]::Optimal)
              $writer = New-Object System.IO.StreamWriter($newEntry.Open(), (New-Object System.Text.UTF8Encoding($false)))
              try {
                $writer.Write($cleanManifest)
              } finally {
                $writer.Dispose()
              }
              continue
            }

            $compLevel = if ($entry.CompressedLength -eq $entry.Length) {
              [System.IO.Compression.CompressionLevel]::NoCompression
            } else {
              [System.IO.Compression.CompressionLevel]::Optimal
            }
            $newEntry = $dstArchive.CreateEntry($name, $compLevel)
            if (-not $name.EndsWith("/")) {
              $inStream = $entry.Open()
              $outStream = $newEntry.Open()
              try {
                $inStream.CopyTo($outStream)
              } finally {
                $outStream.Dispose()
                $inStream.Dispose()
              }
            }
          }
        } finally {
          $dstArchive.Dispose()
        }
      } finally {
        $dstStream.Dispose()
      }
    } finally {
      $srcArchive.Dispose()
    }

    & $JarsignerPath -sigalg SHA256withRSA -digestalg SHA-256 -keystore $ksPath -storepass:env FACTORY_ANDROID_KEYSTORE_PASSWORD -keypass:env FACTORY_ANDROID_KEY_PASSWORD $sanitizedAab $keyAlias
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: jarsigner failed for AAB with exit code $LASTEXITCODE."
      exit 1
    }

    $jarsignerVerifyLines = & $JarsignerPath -verify -strict -verbose -certs $sanitizedAab 2>&1
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: jarsigner -verify -strict failed for signed AAB with exit code $LASTEXITCODE."
      exit 1
    }
    $jarsignerVerifyText = ($jarsignerVerifyLines | ForEach-Object { [string]$_ }) -join "`n"
    if ($jarsignerVerifyText -notmatch "(?i)jar verified\.") {
      Write-Error "FAIL: jarsigner verify output did not confirm 'jar verified.'."
      exit 1
    }

    $keytoolLines = & $KeytoolPath -printcert -rfc -jarfile $sanitizedAab 2>&1
    if ($LASTEXITCODE -ne 0) {
      Write-Error "FAIL: keytool -printcert -rfc -jarfile failed with exit code $LASTEXITCODE."
      exit 1
    }
    $keytoolText = ($keytoolLines | ForEach-Object { [string]$_ }) -join "`n"
    $pemMatches = [regex]::Matches($keytoolText, "-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----")
    if ($pemMatches.Count -lt 1) {
      Write-Error "FAIL: keytool did not report any X.509 signer certificate on the signed AAB."
      exit 1
    }

    $sha256Alg = [System.Security.Cryptography.SHA256]::Create()
    try {
      $uniqueLeafFingerprints = New-Object "System.Collections.Generic.HashSet[string]" ([System.StringComparer]::Ordinal)
      $foundExpected = $false
      foreach ($m in $pemMatches) {
        $b64 = ($m.Value -replace "-----BEGIN CERTIFICATE-----", "" -replace "-----END CERTIFICATE-----", "" -replace "\s+", "")
        $derBytes = [System.Convert]::FromBase64String($b64)
        $x509 = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(,$derBytes)
        $hashBytes = $sha256Alg.ComputeHash($x509.RawData)
        $fp = ([System.BitConverter]::ToString($hashBytes) -replace "-", "").ToLowerInvariant()
        if ($x509.Subject -match "CN=Android Debug") {
          Write-Error "FAIL: Signed AAB still contains an Android Debug certificate ($fp)."
          exit 1
        }
        $isCa = $false
        foreach ($ext in $x509.Extensions) {
          if ($ext -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension] -and $ext.CertificateAuthority) {
            $isCa = $true
          }
        }
        if (-not $isCa) {
          [void]$uniqueLeafFingerprints.Add($fp)
        }
        if ($fp -eq $normalizedExpectedCert) {
          $foundExpected = $true
        }
      }

      if (-not $foundExpected -or $uniqueLeafFingerprints.Count -ne 1 -or (-not $uniqueLeafFingerprints.Contains($normalizedExpectedCert))) {
        Write-Error "FAIL: Signed AAB leaf signer certificate(s) [$($uniqueLeafFingerprints -join ',')] do not exclusively match expected SHA-256 '$normalizedExpectedCert'."
        exit 1
      }
    } finally {
      $sha256Alg.Dispose()
    }
  }

  $outDir = Split-Path -Parent $resolvedOutputPath
  if (-not [string]::IsNullOrWhiteSpace($outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  }
  Copy-Item -LiteralPath $stagedSignedPath -Destination $resolvedOutputPath -Force
  $signedSha256 = (Get-FileHash -LiteralPath $resolvedOutputPath -Algorithm SHA256).Hash.ToLowerInvariant()

  Write-Output (@{
    status = "PASS"
    releaseApprovalId = $approval.id
    releaseChannel = $ReleaseChannel
    format = $Format
    buildConfiguration = $effectiveBuildConfig
    signingKeyRole = $signingKeyRole
    signingTool = if ($Format -eq "apk") { "apksigner" } else { "jarsigner" }
    alignmentTool = if ($Format -eq "apk") { "zipalign" } else { $null }
    sourceArtifactSha256 = $actualSha256
    signedArtifactPath = $resolvedOutputPath
    signedArtifactSha256 = $signedSha256
    verifiedSignerSha256 = $normalizedExpectedCert
    signingStatus = "production_signed"
    signatureVerified = $true
    published = $false
    publishAuthorizationRequired = $true
    completedAtUtc = (Get-Date).ToUniversalTime().ToString("O")
  } | ConvertTo-Json -Depth 4)
  exit 0
} finally {
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
