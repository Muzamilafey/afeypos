@echo off
setlocal
title Afey POS updater
set "AFEY_UPDATE_ROOT=%~dp0"

rem Request administrator rights because the online installer updates Windows services,
rem scheduled tasks, firewall rules and the protected application directory.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 0 } else { exit 1 }"
if errorlevel 1 goto :elevate
goto :update

:elevate
echo Afey POS updates need administrator rights. Approve the Windows prompt to continue.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "try { Start-Process -FilePath '%~f0' -Verb RunAs; exit 0 } catch { exit 1 }"
if errorlevel 1 goto :elevation_failed
exit /b 0

:elevation_failed
echo Administrator access was not approved. No update was made.
pause
exit /b 1

:update
echo.
echo Updating Afey POS with the official online installer...
echo This keeps the existing data and server configuration and reinstalls the startup task.
echo Leave this window open until the health check finishes.
echo.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = 'Stop'; $root = $env:AFEY_UPDATE_ROOT.TrimEnd('\'); if (-not (Test-Path -LiteralPath (Join-Path $root 'app\server\.env'))) { $root = 'C:\AfeyPOS' }; $onlineInstaller = Invoke-RestMethod -Uri 'https://raw.githubusercontent.com/Muzamilafey/afeypos/HEAD/AfeyPOS/installer/windows/install-online.ps1'; & ([scriptblock]::Create($onlineInstaller)) -Root $root"
if errorlevel 1 goto :failed

echo.
echo Waiting for Afey POS and MongoDB to become healthy...
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$root = $env:AFEY_UPDATE_ROOT.TrimEnd('\'); $envFile = Join-Path $root 'app\server\.env'; if (-not (Test-Path -LiteralPath $envFile)) { $root = 'C:\AfeyPOS'; $envFile = Join-Path $root 'app\server\.env' }; if (-not (Get-ScheduledTask -TaskName 'AfeyPOS' -ErrorAction SilentlyContinue)) { exit 1 }; $port = 9999; if (Test-Path -LiteralPath $envFile) { $portLine = Get-Content -LiteralPath $envFile | Where-Object { $_.StartsWith('PORT=') } | Select-Object -First 1; if ($portLine) { $parsed = 0; if ([int]::TryParse($portLine.Substring(5), [ref]$parsed)) { $port = $parsed } } }; $deadline = (Get-Date).AddMinutes(3); do { try { $health = Invoke-RestMethod -Uri ('http://127.0.0.1:{0}/health' -f $port) -TimeoutSec 3; if ($health.status -eq 'ok' -and $health.database.connected -eq $true) { exit 0 } } catch {}; Start-Sleep -Seconds 2 } while ((Get-Date) -lt $deadline); exit 1"
if errorlevel 1 goto :health_failed

echo.
echo Afey POS updated and healthy.
echo The AfeyPOS scheduled task starts the server automatically after Windows restarts.
echo You can close this window.
pause
exit /b 0

:health_failed
echo.
echo The installer finished, but Afey POS did not become healthy within 3 minutes.
echo Check the Afey POS logs and run installer\windows\status.ps1 as Administrator.
goto :failed_pause

:failed
echo.
echo The update did not complete. Afey POS may still be starting; check the installer output above.

:failed_pause
echo.
pause
exit /b 1
