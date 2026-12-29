param(
    [string]$ExtensionId = "",
    [switch]$NoStart,
    [switch]$NoStartup,
    [switch]$NoShortcuts
)

$ErrorActionPreference = 'Stop'
$installDir = $PSScriptRoot
$serviceExe = Join-Path $installDir "mz-service.exe"
$uiExe = Join-Path $installDir "MZ Downloader.exe"
$extDir = Join-Path $installDir "extension"
$nativeDir = Join-Path $installDir "native-host"
$iconPath = Join-Path $installDir "resources\app\assets\icon.ico"

if (-not (Test-Path $serviceExe) -or -not (Test-Path $uiExe)) {
    throw "Please run this script from inside the extracted MZ Downloader folder."
}

Write-Host "=========================================" -ForegroundColor Cyan
Write-Host "  MZ Downloader - Portable Setup" -ForegroundColor Cyan
Write-Host "=========================================" -ForegroundColor Cyan
Write-Host "Install folder: $installDir"

# 1. Generate a fresh per-install bridge token & empty data/ folder (preserves existing data on re-run)
Write-Host "[1/4] Initializing local data and fresh bridge token..."
$initProc = Start-Process -FilePath $serviceExe -ArgumentList "--first-run-init" -WorkingDirectory $installDir -PassThru
$initProc.WaitForExit(10000) | Out-Null

# 2. Register Native Messaging Host for Chrome and Edge pointing to THIS folder
Write-Host "[2/4] Registering Native Messaging Host..."
New-Item -ItemType Directory -Force -Path $nativeDir | Out-Null
$nativeBat = Join-Path $nativeDir "mz-native-host.bat"
$nativeManifestPath = Join-Path $nativeDir "com.mz.downloader.host.json"

$origins = @()
if ($ExtensionId -and ($ExtensionId -match '^[a-p]{32}$')) {
    $origins += "chrome-extension://$ExtensionId/"
} else {
    # Placeholder until user loads unpacked extension and passes -ExtensionId <id>
    $origins += "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"
}

$nativeManifest = @{
    name = "com.mz.downloader.host"
    description = "MZ Downloader Native Messaging Host"
    path = $nativeBat
    type = "stdio"
    allowed_origins = $origins
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($nativeManifestPath, $nativeManifest, (New-Object System.Text.UTF8Encoding $false))

$regPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.mz.downloader.host",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.mz.downloader.host"
)
foreach ($rp in $regPaths) {
    New-Item -Path $rp -Force | Out-Null
    Set-ItemProperty -Path $rp -Name "(Default)" -Value $nativeManifestPath
}

# 3. Register Start-with-Windows for the tiny native service only
if (-not $NoStartup) {
    Write-Host "[3/4] Enabling Start-with-Windows for mz-service.exe..."
    $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    Set-ItemProperty -Path $runKey -Name "MZDownloaderService" -Value "`"$serviceExe`""
}

# 4. Create Desktop and Start Menu shortcuts
if (-not $NoShortcuts) {
    Write-Host "[4/4] Creating Desktop and Start Menu shortcuts..."
    $wsh = New-Object -ComObject WScript.Shell
    $desktopPath = [Environment]::GetFolderPath("Desktop")
    $desktopShortcut = $wsh.CreateShortcut((Join-Path $desktopPath "MZ Downloader.lnk"))
    $desktopShortcut.TargetPath = $uiExe
    $desktopShortcut.WorkingDirectory = $installDir
    if (Test-Path $iconPath) { $desktopShortcut.IconLocation = $iconPath }
    $desktopShortcut.Description = "MZ Downloader - Video, Audio & File Downloader"
    $desktopShortcut.Save()

    $startMenuDir = Join-Path ([Environment]::GetFolderPath("Programs")) "MZ Downloader"
    New-Item -ItemType Directory -Force -Path $startMenuDir | Out-Null
    $startShortcut = $wsh.CreateShortcut((Join-Path $startMenuDir "MZ Downloader.lnk"))
    $startShortcut.TargetPath = $uiExe
    $startShortcut.WorkingDirectory = $installDir
    if (Test-Path $iconPath) { $startShortcut.IconLocation = $iconPath }
    $startShortcut.Description = "MZ Downloader - Video, Audio & File Downloader"
    $startShortcut.Save()
}

if (-not $NoStart) {
    Write-Host "Starting MZ Downloader background service..."
    Start-Process -FilePath $serviceExe -WorkingDirectory $installDir
}

Write-Host ""
Write-Host "Setup complete!" -ForegroundColor Green
Write-Host "To install the browser extension:"
Write-Host "  1. Open chrome://extensions (or edge://extensions)"
Write-Host "  2. Enable 'Developer mode'"
Write-Host "  3. Click 'Load unpacked' and select: $extDir"
if (-not $ExtensionId) {
    Write-Host "  4. (Optional for auto-launch when closed) Copy the 32-char Extension ID and re-run:"
    Write-Host "     powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ExtensionId YOUR_EXTENSION_ID"
}
