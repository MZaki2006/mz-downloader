param(
    [string]$Version = "1.0.3"
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$sourceUnpacked = Join-Path $repoRoot "apps\desktop\release\win-unpacked"
$releaseRoot = Join-Path $repoRoot "release-dist"
$stageDir = Join-Path $releaseRoot "MZ-Downloader-v$Version-win-x64"
$zipPath = Join-Path $releaseRoot "MZ-Downloader-v$Version-win-x64.zip"
$shaPath = "$zipPath.sha256"

if (-not (Test-Path (Join-Path $sourceUnpacked "MZ Downloader.exe"))) {
    throw "Run scripts/package-win.ps1 first."
}

if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

# 1. Copy packaged app (NEVER includes data/ or any personal settings/tokens)
Copy-Item -Path "$sourceUnpacked\*" -Destination $stageDir -Recurse -Force

# 2. Copy top-level extension folder (identical to resources\extension, NEVER includes config.json)
$extTarget = Join-Path $stageDir "extension"
New-Item -ItemType Directory -Force -Path $extTarget | Out-Null
Get-ChildItem (Join-Path $repoRoot "apps\extension") | Where-Object { $_.Name -ne "config.json" } | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination $extTarget -Recurse -Force
}

# 3. Copy native-host folder (without any machine-specific manifest; Setup generates it)
$nativeTarget = Join-Path $stageDir "native-host"
New-Item -ItemType Directory -Force -Path $nativeTarget | Out-Null
Copy-Item -Path (Join-Path $repoRoot "apps\desktop\native-host\mz-native-host.bat") -Destination $nativeTarget -Force

# 4. Copy portable Setup, Uninstall, License, Third-Party Notices, and Quick Install instructions
Copy-Item -Path (Join-Path $repoRoot "scripts\setup-portable.ps1") -Destination (Join-Path $stageDir "Setup-MZ-Downloader.ps1") -Force
Copy-Item -Path (Join-Path $repoRoot "scripts\uninstall-portable.ps1") -Destination (Join-Path $stageDir "Uninstall-MZ-Downloader.ps1") -Force
if (Test-Path (Join-Path $repoRoot "LICENSE")) {
    Copy-Item -Path (Join-Path $repoRoot "LICENSE") -Destination (Join-Path $stageDir "LICENSE") -Force
}
if (Test-Path (Join-Path $repoRoot "NOTICE")) {
    Copy-Item -Path (Join-Path $repoRoot "NOTICE") -Destination (Join-Path $stageDir "NOTICE") -Force
}
if (Test-Path (Join-Path $repoRoot "THIRD-PARTY-NOTICES.md")) {
    Copy-Item -Path (Join-Path $repoRoot "THIRD-PARTY-NOTICES.md") -Destination (Join-Path $stageDir "THIRD-PARTY-NOTICES.md") -Force
}

$setupBat = "@echo off`r`npowershell -ExecutionPolicy Bypass -File `"%~dp0Setup-MZ-Downloader.ps1`" %*`r`npause`r`n"
[System.IO.File]::WriteAllText((Join-Path $stageDir "Setup-MZ-Downloader.bat"), $setupBat, (New-Object System.Text.UTF8Encoding $false))

$installTxt = @"
MZ Downloader v$Version (Portable Windows x64)
==============================================

Quick Start:
1. Extract this entire ZIP to any permanent folder (e.g., D:\Apps\MZ Downloader or C:\Apps\MZ Downloader).
2. Double-click Setup-MZ-Downloader.bat
   - Generates a fresh, private local bridge token on your machine
   - Creates Desktop & Start Menu shortcuts
   - Registers the tiny native background tray service (mz-service.exe)
3. Install the Chrome / Edge browser extension:
   - Open chrome://extensions (or edge://extensions)
   - Turn ON 'Developer mode'
   - Click 'Load unpacked' and select the 'extension' folder inside this directory
   - (Optional) To enable auto-launching the service when fully closed, copy the 32-character
     Extension ID shown in chrome://extensions and run:
       Setup-MZ-Downloader.bat -ExtensionId YOUR_EXTENSION_ID

Uninstall:
- Run Uninstall-MZ-Downloader.ps1 (removes shortcuts, startup entry, and native host registration),
  then delete this folder.
"@
[System.IO.File]::WriteAllText((Join-Path $stageDir "README-INSTALL.txt"), $installTxt, (New-Object System.Text.UTF8Encoding $false))

# Sanity guard: verify ZERO data/ folder and ZERO config.json inside the staged release
if (Test-Path (Join-Path $stageDir "data")) { throw "SAFETY ABORT: data/ folder found in release staging!" }
$leakedCfg = Get-ChildItem $stageDir -Recurse -Filter "config.json"
if ($leakedCfg) { throw "SAFETY ABORT: config.json found in release staging!" }

# Create ZIP using tar.exe (fast, reliable, preserves UTF-8)
Write-Host "Creating portable ZIP: $zipPath ..."
Push-Location $releaseRoot
try {
    tar.exe -a -c -f $zipPath "MZ-Downloader-v$Version-win-x64"
    if ($LASTEXITCODE -ne 0) { throw "tar.exe failed with code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$hash = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
"$hash  MZ-Downloader-v$Version-win-x64.zip" | Out-File -FilePath $shaPath -Encoding ascii -NoNewline
$sizeMB = [math]::Round((Get-Item $zipPath).Length / 1MB, 2)
Write-Host "RELEASE_ZIP_OK: $zipPath ($sizeMB MB)"
Write-Host "SHA256: $hash"
