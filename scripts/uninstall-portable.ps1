param([switch]$KeepData)

$ErrorActionPreference = 'Stop'
$installDir = $PSScriptRoot

Write-Host "Stopping MZ Downloader processes..."
Get-Process -Name "MZ Downloader","mz-service" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

Write-Host "Removing Windows startup entry and Native Messaging Host keys..."
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "MZDownloaderService" -ErrorAction SilentlyContinue
Remove-Item -Path "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.mz.downloader.host" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -Path "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.mz.downloader.host" -Recurse -Force -ErrorAction SilentlyContinue

Write-Host "Removing Desktop and Start Menu shortcuts..."
Remove-Item -Force (Join-Path ([Environment]::GetFolderPath("Desktop")) "MZ Downloader.lnk") -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path ([Environment]::GetFolderPath("Programs")) "MZ Downloader") -ErrorAction SilentlyContinue

Write-Host "Unregistered cleanly. You can now delete the folder: $installDir" -ForegroundColor Green
