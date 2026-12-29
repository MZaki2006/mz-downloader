$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$electronDist = Join-Path $repoRoot "node_modules\electron\dist"
if (-not (Test-Path (Join-Path $electronDist "electron.exe"))) {
    if ($env:MZ_ELECTRON_ZIP -and (Test-Path $env:MZ_ELECTRON_ZIP)) {
        Write-Host "Restoring Electron runtime from MZ_ELECTRON_ZIP..."
        New-Item -ItemType Directory -Force -Path $electronDist | Out-Null
        Expand-Archive -Path $env:MZ_ELECTRON_ZIP -DestinationPath $electronDist -Force
    } else {
        throw "Electron runtime not found at $electronDist. Run 'npm install' first."
    }
}

# Locate Go compiler (PATH or $env:MZ_GO_BIN)
$goBin = $null
if ($env:MZ_GO_BIN -and (Test-Path $env:MZ_GO_BIN)) {
    $goBin = $env:MZ_GO_BIN
} else {
    $cmd = Get-Command go -ErrorAction SilentlyContinue
    if ($cmd) { $goBin = $cmd.Source }
}
if (-not $goBin) {
    throw "Go 1.23+ is required to build mz-service.exe. Add 'go' to PATH or set MZ_GO_BIN."
}

Write-Host "Building native Go service (mz-service.exe)..."
$env:CGO_ENABLED = "0"
$serviceDir = Join-Path $repoRoot "apps\service"
$serviceExe = Join-Path $serviceDir "mz-service.exe"
Push-Location $serviceDir
try {
    & $goBin build -trimpath -ldflags="-s -w -H=windowsgui" -o $serviceExe .
    if ($LASTEXITCODE -ne 0) { throw "Go build failed with code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$outDir = Join-Path $repoRoot "apps\desktop\release\win-unpacked"
if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

Write-Host "Copying Electron UI runtime..."
Copy-Item -Path "$electronDist\*" -Destination $outDir -Recurse -Force

# Rename electron.exe -> MZ Downloader.exe
Rename-Item -Path (Join-Path $outDir "electron.exe") -NewName "MZ Downloader.exe"

# Copy tiny native background service alongside MZ Downloader.exe
Copy-Item -Path $serviceExe -Destination (Join-Path $outDir "mz-service.exe") -Force

# Remove default Electron demo app
$defaultAsar = Join-Path $outDir "resources\default_app.asar"
if (Test-Path $defaultAsar) { Remove-Item -Force $defaultAsar }

# Copy bundled app into resources\app
$appTarget = Join-Path $outDir "resources\app"
New-Item -ItemType Directory -Force -Path $appTarget | Out-Null
Copy-Item -Path (Join-Path $repoRoot "apps\desktop\dist") -Destination (Join-Path $appTarget "dist") -Recurse -Force
Copy-Item -Path (Join-Path $repoRoot "apps\desktop\assets") -Destination (Join-Path $appTarget "assets") -Recurse -Force

$pkgJson = @{
    name = "mz-downloader"
    productName = "MZ Downloader"
    version = "1.0.2"
    main = "dist/main/main.js"
} | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText((Join-Path $appTarget "package.json"), $pkgJson, (New-Object System.Text.UTF8Encoding $false))

# Copy yt-dlp, ffmpeg, ffprobe into resources\bin
$binTarget = Join-Path $outDir "resources\bin"
New-Item -ItemType Directory -Force -Path $binTarget | Out-Null
Copy-Item -Path (Join-Path $repoRoot "tools\bin\*") -Destination $binTarget -Recurse -Force

# Copy browser extension into resources\extension (never copy any local config.json with a secret token)
$extTarget = Join-Path $outDir "resources\extension"
New-Item -ItemType Directory -Force -Path $extTarget | Out-Null
Get-ChildItem (Join-Path $repoRoot "apps\extension") | Where-Object { $_.Name -ne "config.json" } | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination $extTarget -Recurse -Force
}

Write-Host "Packaged successfully to $outDir"
