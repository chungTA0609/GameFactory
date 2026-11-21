<#
.SYNOPSIS
  Guarded MVP Git worktree helper for Mobile Game Agent Factory (FCT-P0-07).
  Manages only the single persistent slot `slot-1` and preserves Unity `Library/`.

.EXAMPLE
  .\scripts\worktree-slot.ps1 -Action status -RepoRoot D:\GameRepo -WorktreesRoot D:\GameWorktrees
  .\scripts\worktree-slot.ps1 -Action init -RepoRoot D:\GameRepo -WorktreesRoot D:\GameWorktrees -BaseBranch main
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("status", "init")]
  [string]$Action,

  [Parameter(Mandatory = $true)]
  [string]$RepoRoot,

  [Parameter(Mandatory = $true)]
  [string]$WorktreesRoot,

  [Parameter(Mandatory = $false)]
  [ValidateSet("slot-1")]
  [string]$SlotId = "slot-1",

  [Parameter(Mandatory = $false)]
  [string]$BaseBranch = "main",

  [Parameter(Mandatory = $false)]
  [string]$UnityProjectRelativePath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$resolvedRepo = (Resolve-Path $RepoRoot).Path
$resolvedWorktreesRoot = [System.IO.Path]::GetFullPath($WorktreesRoot)
$slotPath = Join-Path $resolvedWorktreesRoot $SlotId
$unityRoot = if ([string]::IsNullOrWhiteSpace($UnityProjectRelativePath)) {
  $slotPath
} else {
  Join-Path $slotPath $UnityProjectRelativePath
}
$libraryPath = Join-Path $unityRoot "Library"
$lockFilePath = Join-Path (Join-Path $resolvedWorktreesRoot ".locks") "$SlotId.lock.json"

function Get-SlotUnityProcesses {
  param([string]$TargetPath)
  $norm = $TargetPath.Replace("/", "\").ToLowerInvariant()
  $procs = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -match "^Unity(\.exe)?$" -or
    $_.Name -match "^UnityShaderCompiler" -or
    $_.Name -match "^UnityPackageManager"
  }
  $matched = @()
  foreach ($p in $procs) {
    $cmd = if ($null -eq $p.CommandLine) { "" } else { $p.CommandLine.Replace("/", "\").ToLowerInvariant() }
    if ([string]::IsNullOrWhiteSpace($cmd) -or $cmd.Contains($norm)) {
      $matched += [pscustomobject]@{
        ProcessId   = $p.ProcessId
        Name        = $p.Name
        CommandLine = $p.CommandLine
      }
    }
  }
  return $matched
}

$worktreeList = & git -C $resolvedRepo worktree list --porcelain
if ($LASTEXITCODE -ne 0) {
  throw "git worktree list failed with exit code $LASTEXITCODE"
}

$normSlot = $slotPath.Replace("/", "\").TrimEnd("\").ToLowerInvariant()
$registered = $false
foreach ($line in $worktreeList) {
  if ($line -like "worktree *") {
    $candidate = $line.Substring(9).Trim().Replace("/", "\").TrimEnd("\").ToLowerInvariant()
    if ($candidate -eq $normSlot) {
      $registered = $true
      break
    }
  }
}

$activeUnity = @(Get-SlotUnityProcesses -TargetPath $slotPath)

if ($Action -eq "status") {
  $dirty = $null
  $head = $null
  $branch = $null
  if ($registered -and (Test-Path $slotPath)) {
    $statusLines = @(& git -C $slotPath -c core.quotepath=false status --porcelain --untracked-files=all)
    $dirty = ($statusLines.Count -gt 0)
    $head = (& git -C $slotPath rev-parse HEAD).Trim()
    $branch = (& git -C $slotPath rev-parse --abbrev-ref HEAD).Trim()
  }
  [pscustomobject]@{
    slotId          = $SlotId
    repoRoot        = $resolvedRepo
    worktreePath    = $slotPath
    registeredInGit = $registered
    existsOnDisk    = (Test-Path $slotPath)
    branch          = $branch
    headSha         = $head
    dirty           = $dirty
    libraryPath     = $libraryPath
    libraryExists   = (Test-Path $libraryPath)
    lockFileExists  = (Test-Path $lockFilePath)
    activeUnityCount = $activeUnity.Count
  } | ConvertTo-Json -Depth 4
  exit 0
}

if ($Action -eq "init") {
  if ($activeUnity.Count -gt 0) {
    throw "Refusing init: active Unity process detected for $slotPath."
  }
  if (Test-Path $lockFilePath) {
    throw "Refusing init: external slot lockfile exists at $lockFilePath."
  }
  if ($registered) {
    Write-Output "Persistent worktree slot '$SlotId' already registered at $slotPath (Library preserved)."
    exit 0
  }
  if (Test-Path $slotPath) {
    throw "Refusing init: $slotPath already exists on disk without Git worktree registration."
  }
  New-Item -ItemType Directory -Force -Path $resolvedWorktreesRoot | Out-Null
  & git -C $resolvedRepo worktree add --detach $slotPath $BaseBranch
  if ($LASTEXITCODE -ne 0) {
    throw "git worktree add failed with exit code $LASTEXITCODE"
  }
  Write-Output "Initialized persistent worktree slot '$SlotId' at $slotPath (base=$BaseBranch)."
  exit 0
}
