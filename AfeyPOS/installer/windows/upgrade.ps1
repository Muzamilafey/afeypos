# Safe Windows upgrades are performed by the verified, staged release helper from Settings.
# Do not reintroduce `git pull` or copy arbitrary ZIP contents into the running installation.
param([string]$InstallDir = (Resolve-Path "$PSScriptRoot\..\..").Path, [string]$NewReleaseZip = '')
$ErrorActionPreference = 'Stop'
Write-Error 'Direct in-place upgrades are disabled. Open Settings > Software Updates and install an approved immutable release. If the updater task is not installed, rerun installer\windows\install.ps1 as Administrator first.'
exit 1
