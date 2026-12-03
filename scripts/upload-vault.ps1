<#
.SYNOPSIS
  Optimizes MP4/MOV files for instant web streaming (-movflags +faststart), encrypts & uploads to your rclone vault, and triggers a Jellyfin library scan.

.EXAMPLES
  .\upload-vault.ps1 "C:\Users\George\Downloads\MyVideo.mp4"
  .\upload-vault.ps1 "C:\Users\George\Downloads\Folder" -VideosOnly
  .\upload-vault.ps1 "C:\Users\George\Downloads\Folder" -Subfolder "Trips" -Move
  .\upload-vault.ps1 "C:\Users\George\Downloads\MyVideo.mp4" -SkipFastStart
  .\upload-vault.ps1 -ConfigureScan
#>

param(
  [Parameter(Position = 0)]
  [string]$SourcePath,

  [string]$Subfolder = "",
  [switch]$Move,
  [switch]$VideosOnly,
  [switch]$SkipFastStart,
  [switch]$ConfigureScan
)

$ErrorActionPreference = "Stop"
$ConfigFile = Join-Path $env:APPDATA "rclone\jellyfin-scan.json"
$DefaultServer = "https://media.qualiadept.eu"

function Test-Mp4NeedsFastStart {
  param([Parameter(Mandatory = $true)][string]$FilePath)

  $stream = $null
  try {
    $stream = [System.IO.File]::Open(
      $FilePath,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      [System.IO.FileShare]::ReadWrite
    )
    $len = $stream.Length
    if ($len -lt 32) { return $false }

    $buf = New-Object byte[] 16
    [int64]$pos = 0
    $maxBoxes = 64

    for ($i = 0; $i -lt $maxBoxes -and ($pos + 8) -le $len; $i++) {
      $stream.Position = $pos
      $read = $stream.Read($buf, 0, 8)
      if ($read -lt 8) { break }

      [int64]$boxSize = ([int64]$buf[0] -shl 24) -bor ([int64]$buf[1] -shl 16) -bor ([int64]$buf[2] -shl 8) -bor [int64]$buf[3]
      $boxType = [System.Text.Encoding]::ASCII.GetString($buf, 4, 4)

      if ($boxType -eq "moov") {
        return $false
      }
      if ($boxType -eq "mdat") {
        return $true
      }

      if ($boxSize -eq 1) {
        if (($pos + 16) -gt $len) { break }
        $readExt = $stream.Read($buf, 8, 8)
        if ($readExt -lt 8) { break }
        $boxSize = ([int64]$buf[8] -shl 56) -bor ([int64]$buf[9] -shl 48) -bor ([int64]$buf[10] -shl 40) -bor ([int64]$buf[11] -shl 32) `
                 -bor ([int64]$buf[12] -shl 24) -bor ([int64]$buf[13] -shl 16) -bor ([int64]$buf[14] -shl 8) -bor [int64]$buf[15]
        if ($boxSize -lt 16) { break }
      } elseif ($boxSize -eq 0) {
        break
      } elseif ($boxSize -lt 8) {
        break
      }

      $pos += $boxSize
    }
    return $false
  } catch {
    return $false
  } finally {
    if ($null -ne $stream) { $stream.Dispose() }
  }
}

function Optimize-VaultFastStart {
  param([Parameter(Mandatory = $true)][string]$TargetPath)

  $mp4Exts = @(".mp4", ".m4v", ".mov")
  $itemInfo = Get-Item -LiteralPath $TargetPath
  $candidates = @()

  if ($itemInfo.PSIsContainer) {
    $candidates = @(
      Get-ChildItem -LiteralPath $TargetPath -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $mp4Exts -contains $_.Extension.ToLowerInvariant() }
    )
  } elseif ($mp4Exts -contains $itemInfo.Extension.ToLowerInvariant()) {
    $candidates = @($itemInfo)
  }

  if ($candidates.Count -eq 0) { return }

  $needsFastStart = @($candidates | Where-Object { Test-Mp4NeedsFastStart -FilePath $_.FullName })
  if ($needsFastStart.Count -eq 0) {
    Write-Host ">> FastStart check: all $($candidates.Count) MP4/MOV file(s) already have moov at front." -ForegroundColor DarkGray
    return
  }

  $ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
  if (-not $ffmpegCmd) {
    Write-Warning "$($needsFastStart.Count) MP4/MOV file(s) have their 'moov' index at EOF (slower cloud seek/startup). Install FFmpeg ('winget install Gyan.FFmpeg') for automatic lossless -movflags +faststart optimization!"
    return
  }

  Write-Host ">> Optimizing $($needsFastStart.Count) MP4/MOV file(s) with lossless -movflags +faststart..." -ForegroundColor Cyan
  foreach ($file in $needsFastStart) {
    $randSuffix = [Guid]::NewGuid().ToString("N").Substring(0, 8)
    $tmpFile = Join-Path $file.DirectoryName "$($file.BaseName).faststart-$randSuffix$($file.Extension)"
    $origWriteUtc = $file.LastWriteTimeUtc
    $origLen = $file.Length

    try {
      Write-Host "   [faststart] $($file.Name)" -ForegroundColor Gray
      & ffmpeg -hide_banner -loglevel error -nostdin -y -i $file.FullName -map 0 -c copy -movflags +faststart $tmpFile
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tmpFile)) {
        throw "ffmpeg exited with code $LASTEXITCODE"
      }
      $newLen = (Get-Item -LiteralPath $tmpFile).Length
      if ($newLen -lt [int64]($origLen * 0.95)) {
        throw "remuxed size ($newLen B) unexpectedly smaller than original ($origLen B)"
      }
      Move-Item -LiteralPath $tmpFile -Destination $file.FullName -Force
      (Get-Item -LiteralPath $file.FullName).LastWriteTimeUtc = $origWriteUtc
    } catch {
      Write-Warning "Skipping faststart for '$($file.Name)' (uploading original untouched): $_"
      if (Test-Path -LiteralPath $tmpFile) {
        Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

if ($ConfigureScan) {
  Write-Host "Configure Automatic Jellyfin Library Scan" -ForegroundColor Cyan
  Write-Host "In Jellyfin: Dashboard -> API Keys -> '+' -> Name: VaultUploader -> copy the key." -ForegroundColor Gray
  $apiKey = Read-Host "Paste Jellyfin API Key"
  if ([string]::IsNullOrWhiteSpace($apiKey)) {
    Write-Host "Canceled (no API key entered)." -ForegroundColor Yellow
    exit 1
  }
  $dir = Split-Path -Parent $ConfigFile
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  @{ serverUrl = $DefaultServer; apiKey = $apiKey.Trim() } | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
  Write-Host "Saved locally to $ConfigFile" -ForegroundColor Green
  exit 0
}

if ([string]::IsNullOrWhiteSpace($SourcePath)) {
  Write-Host "Usage: .\upload-vault.ps1 `"C:\path\to\file-or-folder`" [-Subfolder Name] [-Move] [-VideosOnly] [-SkipFastStart]" -ForegroundColor Yellow
  Write-Host "First-time auto-scan setup: .\upload-vault.ps1 -ConfigureScan" -ForegroundColor Gray
  exit 1
}

if (-not (Test-Path -LiteralPath $SourcePath)) {
  Write-Error "Path not found: $SourcePath"
  exit 1
}

if (-not (Get-Command rclone -ErrorAction SilentlyContinue)) {
  Write-Error "rclone is not on PATH. Install with: winget install Rclone.Rclone"
  exit 1
}

if (-not $SkipFastStart) {
  Optimize-VaultFastStart -TargetPath $SourcePath
}

$cmd = if ($Move) { "move" } else { "copy" }
$dest = if ([string]::IsNullOrWhiteSpace($Subfolder)) { "vault:" } else { "vault:$($Subfolder.Trim('/'))" }

$argsList = @($cmd, $SourcePath, $dest, "-P", "--transfers", "4")
if ($VideosOnly) {
  $argsList += @("--include", "*.{mp4,mkv,avi,mov,m4v,webm}")
}

Write-Host ""
Write-Host ">> Encrypting & uploading to $dest ($cmd)..." -ForegroundColor Cyan
& rclone @argsList
if ($LASTEXITCODE -ne 0) {
  Write-Error "rclone exited with code $LASTEXITCODE"
  exit $LASTEXITCODE
}

Write-Host ""
Write-Host "Upload complete!" -ForegroundColor Green

if (Test-Path -LiteralPath $ConfigFile) {
  try {
    $cfg = Get-Content -LiteralPath $ConfigFile -Raw | ConvertFrom-Json
    Write-Host "Waiting 10s for Oracle VM rclone poll, then triggering Jellyfin library scan..." -ForegroundColor Cyan
    Start-Sleep -Seconds 10
    Invoke-RestMethod `
      -Method Post `
      -Uri "$($cfg.serverUrl.TrimEnd('/'))/Library/Refresh" `
      -Headers @{ "X-Emby-Token" = $cfg.apiKey } | Out-Null
    Write-Host "Jellyfin library scan triggered!" -ForegroundColor Green
  } catch {
    Write-Warning "Upload succeeded, but could not trigger Jellyfin scan: $_"
  }
} else {
  Write-Host "Tip: Run '.\upload-vault.ps1 -ConfigureScan' once to auto-scan Jellyfin after every upload." -ForegroundColor Gray
}
