<#
  Afey POS staged updater. Runs only from the Administrator-installed "AfeyPOS Software Updater" task.
  It accepts HMAC-authenticated release requests written by the backend; no commands or paths are accepted
  from GitHub metadata or the browser. All persistent updater state is outside the replaceable app folder.
#>
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$InstallDir, [Parameter(Mandatory = $true)][string]$UpdateDir, [string]$NodeExe = '', [string]$NpmCmd = '')

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$UpdateDir = [IO.Path]::GetFullPath($UpdateDir).TrimEnd('\')
$script:NodeExe = if ($NodeExe -and (Test-Path -LiteralPath $NodeExe)) { $NodeExe } elseif (Get-Command node.exe -ErrorAction SilentlyContinue) { (Get-Command node.exe).Source } else { Join-Path $env:ProgramFiles 'nodejs\node.exe' }
$script:NpmCmd = if ($NpmCmd -and (Test-Path -LiteralPath $NpmCmd)) { $NpmCmd } else { Join-Path (Split-Path -Parent $script:NodeExe) 'npm.cmd' }
$RequestDir = Join-Path $UpdateDir 'requests'
$ProgressDir = Join-Path $UpdateDir 'progress'
$LogDir = Join-Path $UpdateDir 'logs'
$DbService = 'AfeyMongoDB'
$script:Run = $null
$script:LogFile = $null
$script:Key = $null
$script:UpdateToken = $null
$script:StartedAt = $null
$script:RecoveryJournal = $null
$script:Tail = New-Object 'System.Collections.Generic.List[string]'

New-Item -ItemType Directory -Force -Path $RequestDir, $ProgressDir, $LogDir | Out-Null
$mutex = New-Object System.Threading.Mutex($false, 'Global\AfeyPOSSoftwareUpdater')
$owned = $false
try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { exit 0 }

function Read-EnvValue([string]$name) {
  $files = @((Join-Path $InstallDir 'server\.env'))
  if ($script:RecoveryJournal) { $files += (Join-Path $script:RecoveryJournal.backupRoot 'server.env'); $files += (Join-Path $script:RecoveryJournal.previousApp 'server\.env') }
  foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath $file)) { continue }
    $line = Get-Content -LiteralPath $file | Where-Object { $_ -match ('^' + [regex]::Escape($name) + '=') } | Select-Object -First 1
    if ($line) { return ($line -split '=', 2)[1].Trim() }
  }
  return ''
}

function Initialize-SigningKey {
  $encoded = Read-EnvValue 'ENCRYPTION_KEY'
  $token = Read-EnvValue 'AFEY_UPDATE_SERVICE_TOKEN'
  if (-not $encoded -or -not $token) {
    $secretFile = Join-Path $UpdateDir 'updater-secrets.json'
    if (Test-Path -LiteralPath $secretFile) {
      $secrets = Get-Content -LiteralPath $secretFile -Raw | ConvertFrom-Json
      if (-not $encoded) { $encoded = [string]$secrets.encryptionKey }
      if (-not $token) { $token = [string]$secrets.serviceToken }
    }
  }
  if (-not $encoded) { throw 'The protected update signing key is missing from server configuration.' }
  $script:Key = [Convert]::FromBase64String($encoded)
  if ($script:Key.Length -ne 32) { throw 'The protected update signing key is invalid.' }
  $script:UpdateToken = $token
  if ($script:UpdateToken.Length -lt 32) { throw 'The local update service token is missing; rerun the Administrator installer.' }
}

function Get-Hmac([byte[]]$bytes) {
  $h = New-Object Security.Cryptography.HMACSHA256(,$script:Key)
  try { return ([BitConverter]::ToString($h.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() } finally { $h.Dispose() }
}

function Test-Hmac([byte[]]$bytes, [string]$expected) {
  if ($expected -notmatch '^[a-fA-F0-9]{64}$') { return $false }
  $actual = Get-Hmac $bytes
  $diff = 0
  for ($i = 0; $i -lt 64; $i++) { $diff = $diff -bor ([int][char]$actual[$i] -bxor [int][char]$expected.ToLowerInvariant()[$i]) }
  return $diff -eq 0
}

function Write-Log([string]$text) {
  if (-not $script:LogFile) { $script:LogFile = Join-Path $LogDir ((Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss') + '.log') }
  $clean = [string]$text
  $clean = [regex]::Replace($clean, '(?i)(JWT_ACCESS_SECRET|ENCRYPTION_KEY|AFEY_UPDATE_SERVICE_TOKEN|MONGODB_PASSWORD|SMTP_PASSWORD|SYNC_TOKEN)=([^\s]+)', '$1=[redacted]')
  $clean = [regex]::Replace($clean, '(?i)mongodb(?:\+srv)?://[^\s"'']+', 'mongodb://[redacted]')
  $clean = [regex]::Replace($clean, '(?i)Bearer\s+[^\s]+', 'Bearer [redacted]')
  $clean = $clean -replace '[\r\n]+', ' '
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $clean"
  Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
  if ($script:Tail.Count -ge 30) { $script:Tail.RemoveAt(0) }
  $script:Tail.Add($clean.Substring(0, [Math]::Min(500, $clean.Length)))
}

function Write-State([string]$status, [string]$stage, [string]$message, [Nullable[int]]$percent = $null, [long]$downloaded = 0, [long]$total = 0, [string]$backup = '', [string]$migration = 'not_started', [string]$rollback = 'not_needed', [string]$errorText = '', [string]$completedAt = '') {
  if (-not $script:Run) { return }
  $value = [ordered]@{
    runId = $script:Run.runId; status = $status; stage = $stage; percent = $percent
    downloadedBytes = $downloaded; totalBytes = $total; message = $message
    startedAt = if ($script:StartedAt) { $script:StartedAt } else { $null }
    completedAt = if ($completedAt) { $completedAt } else { $null }
    backupLocation = if ($backup) { $backup } else { $null }
    migrationStatus = $migration; rollbackStatus = $rollback; error = if ($errorText) { $errorText } else { $null }
    logTail = @($script:Tail.ToArray()); at = (Get-Date).ToUniversalTime().ToString('o')
  }
  $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($value | ConvertTo-Json -Depth 10 -Compress))
  $file = Join-Path $ProgressDir ($script:Run.runId + '.json')
  $sigFile = Join-Path $ProgressDir ($script:Run.runId + '.hmac')
  $temp = $file + '.tmp'
  [IO.File]::WriteAllBytes($temp, $bytes)
  [IO.File]::WriteAllText($sigFile + '.tmp', (Get-Hmac $bytes), [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $temp -Destination $file -Force
  Move-Item -LiteralPath ($sigFile + '.tmp') -Destination $sigFile -Force
}

function Control-Server([string]$operation) {
  $portText = Read-EnvValue 'PORT'
  $port = if ($portText -match '^\d{2,5}$') { [int]$portText } else { 9999 }
  $headers = @{ 'X-Afey-Update-Token' = $script:UpdateToken }
  return Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/internal/software-updates/control" -Headers $headers -ContentType 'application/json' -Body (@{ operation = $operation } | ConvertTo-Json -Compress) -TimeoutSec 5
}

function Get-Health {
  $portText = Read-EnvValue 'PORT'
  $port = if ($portText -match '^\d{2,5}$') { [int]$portText } else { 9999 }
  return Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$port/health" -TimeoutSec 4
}

function Wait-Health([int]$seconds = 180) {
  $until = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $until) {
    try {
      $health = Get-Health
      if ($health.status -eq 'ok' -and $health.database.connected -eq $true) {
        $control = Control-Server 'status'
        if ($null -ne $control.activeWrites -and $null -ne $control.openShifts) { return $true }
      }
    } catch { }
    Start-Sleep -Seconds 2
  }
  return $false
}

function Start-POS {
  Remove-Item -LiteralPath (Join-Path $InstallDir 'server\.maintenance') -Force -ErrorAction SilentlyContinue
  $task = Get-ScheduledTask -TaskName 'AfeyPOS' -ErrorAction SilentlyContinue
  if ($task -and $task.State -ne 'Running') { Start-ScheduledTask -TaskName 'AfeyPOS' }
}

function Write-ActivationJournal($request, [string]$backupRoot, [string]$previousApp, [string]$failedApp) {
  $value = [ordered]@{
    schemaVersion = 1; runId = $request.runId; targetVersion = $request.release.version; targetCommit = $request.release.commit
    previousVersion = $request.previousVersion; backupRoot = $backupRoot
    previousApp = $previousApp; failedApp = $failedApp; at = (Get-Date).ToUniversalTime().ToString('o')
  }
  $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($value | ConvertTo-Json -Depth 5 -Compress))
  $file = Join-Path $UpdateDir 'activation.json'; $sig = Join-Path $UpdateDir 'activation.hmac'
  [IO.File]::WriteAllText($sig + '.tmp', (Get-Hmac $bytes), [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath ($sig + '.tmp') -Destination $sig -Force
  [IO.File]::WriteAllBytes($file + '.tmp', $bytes)
  Move-Item -LiteralPath ($file + '.tmp') -Destination $file -Force
}

function Remove-ActivationJournal {
  Remove-Item -LiteralPath (Join-Path $UpdateDir 'activation.json'), (Join-Path $UpdateDir 'activation.hmac') -Force -ErrorAction SilentlyContinue
}

function Get-InstalledVersion([string]$root) {
  $file = Join-Path $root 'package.json'
  if (-not (Test-Path -LiteralPath $file)) { return '' }
  try { return [string](Get-Content -LiteralPath $file -Raw | ConvertFrom-Json).version } catch { return '' }
}

function Get-InstalledCommit([string]$root) {
  $file = Join-Path $root '.release.json'
  if (-not (Test-Path -LiteralPath $file)) { return '' }
  try {
    $commit = [string](Get-Content -LiteralPath $file -Raw | ConvertFrom-Json).commitSha
    if ($commit -match '^[a-fA-F0-9]{40}$') { return $commit.ToLowerInvariant() }
  } catch { }
  return ''
}

function Move-RequestToCompleted([string]$runId) {
  $completed = Join-Path $RequestDir 'completed'
  New-Item -ItemType Directory -Force -Path $completed | Out-Null
  foreach ($suffix in @('.json', '.json.hmac')) {
    $source = Join-Path $RequestDir ($runId + $suffix)
    if (Test-Path -LiteralPath $source) { Move-Item -LiteralPath $source -Destination $completed -Force -ErrorAction SilentlyContinue }
  }
}

function Copy-InstalledRunner {
  $current = Join-Path $InstallDir 'installer\windows\update-runner.ps1'
  if (-not (Test-Path -LiteralPath $current)) { return $false }
  try {
    $target = Join-Path $UpdateDir 'update-runner.ps1'; $temp = $target + '.new'
    Copy-Item -LiteralPath $current -Destination $temp -Force
    Move-Item -LiteralPath $temp -Destination $target -Force
    icacls $target /inheritance:r /grant:r "Administrators:F" "SYSTEM:F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Updater file ACL update failed.' }
    return $true
  } catch { Write-Log "Could not refresh the external updater helper; its existing version was retained: $($_.Exception.Message)"; return $false }
}

function Stop-CurrentAfeyPOS {
  try { $null = Control-Server 'drain'; $null = Control-Server 'shutdown' } catch { }
  $portText = Read-EnvValue 'PORT'; $port = if ($portText -match '^\d{2,5}$') { [int]$portText } else { 9999 }
  for ($i = 0; $i -lt 120; $i++) {
    $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if (-not $listener) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Recover-InterruptedActivation {
  $file = Join-Path $UpdateDir 'activation.json'; $sigFile = Join-Path $UpdateDir 'activation.hmac'
  if (-not (Test-Path -LiteralPath $file)) { return $true }
  try {
    $bytes = [IO.File]::ReadAllBytes($file)
    if (-not (Test-Hmac $bytes ((Get-Content -LiteralPath $sigFile -Raw).Trim()))) { throw 'The activation recovery journal signature is invalid.' }
    $journal = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    if ($journal.schemaVersion -ne 1 -or $journal.runId -notmatch '^[a-f0-9-]{36}$') { throw 'The activation recovery journal is invalid.' }
    $expectedBackup = Join-Path (Join-Path $UpdateDir 'backups') $journal.runId
    $expectedPrevious = Join-Path $expectedBackup 'previous-app'
    $expectedFailed = Join-Path $expectedBackup 'failed-app'
    if ([IO.Path]::GetFullPath([string]$journal.backupRoot) -ine [IO.Path]::GetFullPath($expectedBackup) -or [IO.Path]::GetFullPath([string]$journal.previousApp) -ine [IO.Path]::GetFullPath($expectedPrevious) -or [IO.Path]::GetFullPath([string]$journal.failedApp) -ine [IO.Path]::GetFullPath($expectedFailed)) { throw 'The activation recovery journal paths do not match this installation.' }
    $script:RecoveryJournal = $journal
    $script:Run = @{ runId = $journal.runId }
    $script:StartedAt = [string]$journal.at
    $script:LogFile = Join-Path $LogDir ($journal.runId + '.log')
    Write-Log 'Recovering an interrupted Afey POS activation.'

    $installed = Get-InstalledVersion $InstallDir
    $installedCommit = Get-InstalledCommit $InstallDir
    $targetActivated = if ($journal.targetCommit -match '^[a-fA-F0-9]{40}$') { $installedCommit -eq ([string]$journal.targetCommit).ToLowerInvariant() } else { $installed -eq $journal.targetVersion }
    if ($targetActivated) {
      Start-POS
      if (Wait-Health 180) {
        Remove-Item -LiteralPath (Join-Path $InstallDir 'server\.update-serving') -Force -ErrorAction SilentlyContinue
        $null = Control-Server 'resume'
        Copy-InstalledRunner
        Write-State 'succeeded' 'completed' 'The interrupted update passed health checks and was completed during recovery' 100 0 0 $expectedBackup 'none' 'not_needed' '' ((Get-Date).ToUniversalTime().ToString('o'))
        Move-RequestToCompleted $journal.runId; Remove-ActivationJournal
        return $true
      }
    }

    if (Test-Path -LiteralPath $expectedPrevious) {
      if (-not (Stop-CurrentAfeyPOS)) { throw 'The Afey POS server did not stop gracefully for rollback; recovery kept both application folders untouched.' }
      if (Test-Path -LiteralPath $InstallDir) {
        $failedTarget = $expectedFailed
        if (Test-Path -LiteralPath $failedTarget) { $failedTarget += '-' + (Get-Date -Format 'yyyyMMddHHmmss') }
        Move-Item -LiteralPath $InstallDir -Destination $failedTarget -Force
      }
      Move-Item -LiteralPath $expectedPrevious -Destination $InstallDir -Force
      New-Item -ItemType File -Force -Path (Join-Path $InstallDir 'server\.update-serving') | Out-Null
      Start-POS
      if (-not (Wait-Health 180)) { throw 'The previous Afey POS version failed its recovery health check.' }
      Remove-Item -LiteralPath (Join-Path $InstallDir 'server\.update-serving') -Force -ErrorAction Stop
      $null = Control-Server 'resume'
      Write-State 'rolled_back' 'completed' 'The interrupted update was rolled back and the previous version passed health checks' 0 0 0 $expectedBackup 'none' 'succeeded' 'Recovery restored the previous application version' ((Get-Date).ToUniversalTime().ToString('o'))
      Move-RequestToCompleted $journal.runId; Remove-ActivationJournal
      return $true
    }

    $previousStillInstalled = $installed -eq $journal.previousVersion -and (-not $journal.targetCommit -or $installedCommit -ne ([string]$journal.targetCommit).ToLowerInvariant())
    if ($previousStillInstalled) {
      Start-POS
      if (Wait-Health 180) {
        try { $null = Control-Server 'resume' } catch { }
        Write-State 'failed' 'completed' 'The update stopped before activation; the installed version is healthy and unchanged' 0 0 0 $expectedBackup 'not_started' 'not_needed' 'The interrupted update did not activate' ((Get-Date).ToUniversalTime().ToString('o'))
        Move-RequestToCompleted $journal.runId; Remove-ActivationJournal
        return $true
      }
    }
    Write-State 'rollback_failed' 'completed' 'Afey POS recovery needs attention. The previous application and backups were preserved.' 0 0 0 $expectedBackup 'failed' 'failed' 'Automatic recovery could not verify a healthy application version' ((Get-Date).ToUniversalTime().ToString('o'))
    return $false
  } catch {
    Write-Log "Interrupted update recovery failed: $($_.Exception.Message)"
    return $false
  } finally { $script:RecoveryJournal = $null }
}

function Assert-ReleaseRequest($value) {
  if ($value.schemaVersion -ne 1 -or $value.runId -notmatch '^[a-f0-9-]{36}$' -or -not $value.previousVersion) { throw 'The updater request format is invalid.' }
  if ([IO.Path]::GetFullPath([string]$value.appRoot).TrimEnd('\') -ine $InstallDir -or [IO.Path]::GetFullPath([string]$value.updateRoot).TrimEnd('\') -ine $UpdateDir) { throw 'The updater request targets a different installation.' }
  $r = $value.release; $m = $r.manifest
  if ($r.version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$' -or $r.commit -notmatch '^[a-fA-F0-9]{40}$' -or $r.channel -notin @('commit', 'stable', 'beta')) { throw 'The update identity is invalid.' }
  if (($r.channel -eq 'commit' -and $r.tag -ne "commit-$($r.commit.Substring(0, 12))") -or ($r.channel -ne 'commit' -and $r.tag -ne "v$($r.version)")) { throw 'The update identity is invalid.' }
  if ($m.schemaVersion -ne 1 -or $m.appVersion -ne $r.version -or $m.tag -ne $r.tag -or $m.commitSha -ine $r.commit -or $m.channel -ne $r.channel) { throw 'The release manifest identity does not match the requested release.' }
  if ($m.migrationStrategy -ne 'expand-contract' -or @($m.migrations).Count -ne 0) { throw 'The release has unsupported database migrations. No files were changed.' }
  $url = [Uri]$r.packageUrl
  if ($r.channel -eq 'commit') {
    $expectedUrlPath = "/Muzamilafey/afeypos/zip/$($r.commit)"
    if ($m.packageAsset -ne "afeypos-commit-$($r.commit).zip" -or $m.packageSha256 -ne '' -or [long]$m.packageSize -ne 0 -or [long]$r.sizeBytes -ne 0 -or $url.Scheme -ne 'https' -or $url.Host -ne 'codeload.github.com' -or $url.UserInfo -or $url.Query -or $url.Fragment -or $url.AbsolutePath -ine $expectedUrlPath) { throw 'The source archive is not pinned to the approved Afey POS commit.' }
  } else {
    if ($m.packageSha256 -notmatch '^[a-fA-F0-9]{64}$' -or [long]$m.packageSize -lt 1 -or [long]$m.packageSize -gt 2000000000 -or [long]$m.packageSize -ne [long]$r.sizeBytes) { throw 'The package checksum or size is invalid.' }
    $expectedUrlPath = "/Muzamilafey/afeypos/releases/download/$($r.tag)/afeypos-$($r.tag).zip"
    if ($m.packageAsset -ne "afeypos-$($r.tag).zip" -or $url.Scheme -ne 'https' -or $url.Host -ne 'github.com' -or $url.UserInfo -or $url.Query -or $url.Fragment -or $url.AbsolutePath -ine $expectedUrlPath) { throw 'The release package is not from the official Afey POS GitHub release.' }
    if (($r.channel -eq 'stable' -and $r.version.Contains('-')) -or ($r.channel -eq 'beta' -and -not $r.version.Contains('-'))) { throw 'The release channel does not match its version.' }
  }
}

function Verify-Request([string]$file) {
  $bytes = [IO.File]::ReadAllBytes($file)
  $sig = (Get-Content -LiteralPath ($file + '.hmac') -Raw).Trim()
  if (-not (Test-Hmac $bytes $sig)) { throw 'The update request signature is invalid.' }
  $value = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
  Assert-ReleaseRequest $value
  return $value
}

function Get-ExceptionSummary([Exception]$exception) {
  $parts = New-Object 'System.Collections.Generic.List[string]'
  while ($exception) {
    $message = [string]$exception.Message
    if ($message) { $parts.Add(($exception.GetType().Name + ': ' + $message)) }
    $exception = $exception.InnerException
  }
  if ($parts.Count -eq 0) { return 'The download failed without an exception message.' }
  return ($parts -join ' --> ')
}

function Test-TransientDownloadError([Exception]$exception) {
  while ($exception) {
    if ($exception -is [Net.Http.HttpRequestException] -or
        $exception -is [Net.Sockets.SocketException] -or
        $exception -is [OperationCanceledException] -or
        $exception -is [TimeoutException] -or
        $exception.GetType().FullName -eq 'System.Net.Http.HttpIOException') { return $true }
    $exception = $exception.InnerException
  }
  return $false
}

function Download-ReleaseAttempt($release, [string]$zipPath) {
  Add-Type -AssemblyName System.Net.Http
  $handler = [Net.Http.HttpClientHandler]::new()
  $client = [Net.Http.HttpClient]::new($handler)
  $client.Timeout = [TimeSpan]::FromMinutes(30)
  $request = $null; $response = $null; $stream = $null; $output = $null
  try {
    $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, [Uri]$release.packageUrl)
    $request.Headers.Add('User-Agent', 'AfeyPOS-Software-Update-Manager')
    $request.Headers.Add('Accept', 'application/octet-stream')
    $response = $client.SendAsync($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode) {
      $status = [int]$response.StatusCode
      if ($status -eq 408 -or $status -eq 429 -or $status -ge 500) { throw [Net.Http.HttpRequestException]::new("GitHub returned retryable HTTP $status.") }
      throw "GitHub package download failed (HTTP $status)."
    }
    $final = $response.RequestMessage.RequestUri
    $allowedHosts = if ($release.channel -eq 'commit') { @('codeload.github.com') } else { @('github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com') }
    if ($final.Scheme -ne 'https' -or $final.Host -notin $allowedHosts) { throw 'GitHub redirected the package to an unapproved host.' }
    if ($release.channel -eq 'commit' -and ($final.AbsolutePath -ine "/Muzamilafey/afeypos/zip/$($release.commit)" -or $final.Query -or $final.Fragment)) { throw 'GitHub redirected the source archive away from the pinned commit.' }
    try { $stream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult() }
    catch { throw [Net.Http.HttpRequestException]::new(('Could not open the GitHub package response stream: ' + (Get-ExceptionSummary $_.Exception)), $_.Exception) }
    $output = [IO.File]::Open($zipPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $buffer = New-Object byte[] (128 * 1024); [long]$received = 0; $lastUpdate = Get-Date
      $total = if ($response.Content.Headers.ContentLength) { [long]$response.Content.Headers.ContentLength } else { [long]$release.manifest.packageSize }
      if ($release.channel -eq 'commit' -and $total -gt 2000000000) { throw 'The GitHub source archive exceeds the updater size limit.' }
      while ($true) {
        # ResponseHeadersRead leaves the body stream outside HttpClient.Timeout. Bound each read
        # separately so a stalled connection is retried instead of hanging the updater indefinitely.
        $readTimeout = [Threading.CancellationTokenSource]::new()
        $readTimeout.CancelAfter([TimeSpan]::FromSeconds(120))
        try { $read = $stream.ReadAsync($buffer, 0, $buffer.Length, $readTimeout.Token).GetAwaiter().GetResult() }
        catch { throw [Net.Http.HttpRequestException]::new(('GitHub package response stream read failed: ' + (Get-ExceptionSummary $_.Exception)), $_.Exception) }
        finally { $readTimeout.Dispose() }
        if ($read -le 0) { break }
        $output.Write($buffer, 0, $read); $received += $read
        $maxBytes = if ($release.channel -eq 'commit') { 2000000000L } else { [long]$release.manifest.packageSize }
        if ($received -gt $maxBytes) { throw 'The GitHub package exceeded the allowed source size.' }
        if (((Get-Date) - $lastUpdate).TotalMilliseconds -ge 400) {
          $pct = if ($total -gt 0) { [int][Math]::Floor(100 * $received / $total) } else { $null }
          $message = if ($release.channel -eq 'commit') { 'Downloading pinned Afey POS source commit' } else { 'Downloading approved Afey POS release' }
          Write-State 'running' 'download' $message $pct $received $total
          $lastUpdate = Get-Date
        }
      }
      $output.Flush()
      if ($received -lt 1) { throw 'The downloaded package was empty.' }
      if ($total -gt 0 -and $received -ne $total) {
        throw [Net.Http.HttpRequestException]::new("GitHub ended the package stream early: received $received of $total bytes.")
      }
      if ($release.channel -ne 'commit' -and $received -ne [long]$release.manifest.packageSize) { throw 'The downloaded package size does not match the signed request.' }
      if ($total -le 0) { $total = $received }
      Write-State 'running' 'download' 'Download complete' 100 $received $total
    } finally { $output.Dispose() }
  } finally {
    if ($stream) { $stream.Dispose() }
    if ($response) { $response.Dispose() }
    if ($request) { $request.Dispose() }
    $client.Dispose(); $handler.Dispose()
  }
}

function Download-Release($release, [string]$zipPath) {
  $maxAttempts = 3
  for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    try {
      Download-ReleaseAttempt $release $zipPath
      return
    } catch {
      $summary = Get-ExceptionSummary $_.Exception
      $retry = Test-TransientDownloadError $_.Exception
      Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
      Write-Log "Package download attempt $attempt of $maxAttempts failed: $summary"
      if (-not $retry -or $attempt -ge $maxAttempts) {
        throw "GitHub package download failed after $attempt attempt(s): $summary"
      }
      Start-Sleep -Seconds ([int][Math]::Pow(2, $attempt))
    }
  }
}

function Expand-VerifiedArchive([string]$zipPath, [string]$destination) {
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  New-Item -ItemType Directory -Force -Path $destination | Out-Null
  $rootPrefix = [IO.Path]::GetFullPath($destination).TrimEnd('\') + '\'
  $archive = [IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    if ($archive.Entries.Count -gt 100000) { throw 'The release archive contains too many entries.' }
    [long]$expandedBytes = 0
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName
      $segments = $name -split '[\\/]'
      if (-not $name -or $name.Length -gt 220 -or $name.StartsWith('/') -or $name.StartsWith('\') -or $name -match '[:*?"<>|]' -or $segments -contains '..' -or $segments -contains '.' -or $segments.Where({ $_ -match '[ .]$' }).Count -gt 0 -or $segments.Where({ $_ -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)' }).Count -gt 0) { throw 'The release archive contains an unsafe Windows path.' }
      if (($expandedBytes + [long]$entry.Length) -gt 4GB) { throw 'The release archive expands beyond the safe staging size limit.' }
      $mode = (($entry.ExternalAttributes -shr 16) -band 0xF000)
      $dosAttributes = [IO.FileAttributes]($entry.ExternalAttributes -band 0xFFFF)
      if ($mode -eq 0xA000 -or ($dosAttributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'The release archive contains a symbolic link or reparse point.' }
      $target = [IO.Path]::GetFullPath((Join-Path $destination ($name -replace '/', '\')))
      if (-not $target.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'The release archive attempted to write outside its staging folder.' }
      if ($name.EndsWith('/')) { New-Item -ItemType Directory -Force -Path $target | Out-Null; continue }
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
      $src = $entry.Open(); $dst = [IO.File]::Open($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try {
        $buffer = New-Object byte[] (128 * 1024); [long]$entryBytes = 0
        while (($read = $src.Read($buffer, 0, $buffer.Length)) -gt 0) {
          $entryBytes += $read; $expandedBytes += $read
          if ($entryBytes -gt [long]$entry.Length -or $expandedBytes -gt 4GB) { throw 'The expanded release archive exceeds its declared safe size.' }
          $dst.Write($buffer, 0, $read)
        }
        if ($entryBytes -ne [long]$entry.Length) { throw 'A release archive entry did not match its declared size.' }
      } finally { $src.Dispose(); $dst.Dispose() }
    }
  } finally { $archive.Dispose() }
}

function Run-Npm([string]$working, [string[]]$arguments) {
  if (-not (Test-Path -LiteralPath $script:NpmCmd)) { throw 'The installed Node.js npm command was not found.' }
  Write-Log ("Running fixed build step: npm " + ($arguments -join ' '))
  $processInfo = New-Object System.Diagnostics.ProcessStartInfo
  $processInfo.FileName = $env:ComSpec
  $processInfo.Arguments = '/d /s /c ""' + $script:NpmCmd + '" ' + ($arguments -join ' ') + '"'
  $processInfo.WorkingDirectory = $working
  $processInfo.UseShellExecute = $false
  $processInfo.CreateNoWindow = $true
  $processInfo.RedirectStandardOutput = $true
  $processInfo.RedirectStandardError = $true
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $processInfo
  try {
    if (-not $process.Start()) { throw 'Windows did not start the npm process.' }
    $stdoutTask = $process.StandardOutput.ReadLineAsync()
    $stderrTask = $process.StandardError.ReadLineAsync()
    $stdoutDone = $false; $stderrDone = $false
    while (-not $process.HasExited -or -not $stdoutDone -or -not $stderrDone) {
      if (-not $stdoutDone -and $stdoutTask.IsCompleted) {
        $line = $stdoutTask.GetAwaiter().GetResult()
        if ($null -eq $line) { $stdoutDone = $true }
        else { Write-Log $line; $stdoutTask = $process.StandardOutput.ReadLineAsync() }
      }
      if (-not $stderrDone -and $stderrTask.IsCompleted) {
        $line = $stderrTask.GetAwaiter().GetResult()
        if ($null -eq $line) { $stderrDone = $true }
        else { Write-Log "npm stderr: $line"; $stderrTask = $process.StandardError.ReadLineAsync() }
      }
      if (-not $stdoutDone -or -not $stderrDone) { Start-Sleep -Milliseconds 25 }
    }
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "The staged application build step failed (exit $($process.ExitCode))." }
  } catch {
    $failure = $_
    $detail = Get-ExceptionSummary $failure.Exception
    Write-Log "The npm process failed: $detail"
    if ($failure.ScriptStackTrace) { Write-Log "PowerShell stack: $($failure.ScriptStackTrace)" }
    throw "The staged npm command failed: $detail"
  } finally { $process.Dispose() }
}

function Run-DatabaseBackup([string]$backupDir) {
  $server = Join-Path $InstallDir 'server'
  $env:BACKUP_DIR = $backupDir
  Push-Location $server
  try {
    & $script:NodeExe --env-file=.env dist/scripts/backup.js 2>&1 | ForEach-Object { Write-Log ([string]$_) }
    if ($LASTEXITCODE -ne 0) { throw 'MongoDB application backup failed; the installed application has not been changed.' }
  } finally { Pop-Location; Remove-Item Env:\BACKUP_DIR -ErrorAction SilentlyContinue }
  $backup = Get-ChildItem -LiteralPath $backupDir -Filter 'afeypos-full-*.ndjson.gz' -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $backup -or -not (Test-Path ($backup.FullName + '.sha256'))) { throw 'The MongoDB backup file or checksum is missing.' }
  $expected = (Get-Content -LiteralPath ($backup.FullName + '.sha256') -Raw).Trim().Split(' ')[0]
  $actual = (Get-FileHash -LiteralPath $backup.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected.ToLowerInvariant()) { throw 'The MongoDB backup checksum did not verify.' }
  return $backup.FullName
}

function Get-DirectoryBytes([string]$directory) {
  if (-not (Test-Path -LiteralPath $directory)) { return [long]0 }
  [long]$sum = 0
  Get-ChildItem -LiteralPath $directory -File -Recurse -ErrorAction Stop | ForEach-Object { $sum += $_.Length }
  return $sum
}

function Run-Update($request, [string]$requestFile) {
  $script:Run = $request
  $script:StartedAt = (Get-Date).ToUniversalTime().ToString('o')
  $script:LogFile = Join-Path $LogDir ($request.runId + '.log')
  $version = $request.release.version
  $backupRoot = Join-Path (Join-Path $UpdateDir 'backups') $request.runId
  $stageRoot = Join-Path (Join-Path $UpdateDir 'staging') $request.runId
  $zipPath = Join-Path (Join-Path $UpdateDir 'downloads') ($request.release.manifest.packageAsset)
  $previousApp = Join-Path $backupRoot 'previous-app'
  $failedApp = Join-Path $backupRoot 'failed-app'
  $maintenance = Join-Path $InstallDir 'server\.maintenance'
  $dbBackupDir = Join-Path $backupRoot 'database'
  $backupLocation = $backupRoot
  $migrationState = 'not_started'
  $activationStarted = $false
  $drained = $false
  try {
    Write-Log "Accepted authenticated request for $version ($($request.release.tag), $($request.release.commit))."
    Write-State 'running' 'preparing' 'Preparing update' $null
    if ([IO.Path]::GetPathRoot($InstallDir) -ine [IO.Path]::GetPathRoot($UpdateDir)) { throw 'The updater workspace must be on the same drive as Afey POS.' }
    $service = Get-Service -Name $DbService -ErrorAction Stop
    if ($service.Status -ne 'Running') { throw 'The Afey POS MongoDB service is not running.' }
    $package = Get-Content -LiteralPath (Join-Path $InstallDir 'package.json') -Raw | ConvertFrom-Json
    if ($package.version -ne $request.previousVersion) { throw 'The installed version changed after this update was checked. Check for updates again.' }
    if (-not (Wait-Health 10)) { throw 'Afey POS or MongoDB is not healthy. No update files were changed.' }
    if (-not (Test-Path -LiteralPath $script:NodeExe)) { throw 'The installed Node.js runtime was not found.' }
    $nodeVersion = (& $script:NodeExe -p 'process.versions.node').Trim()
    $minimumNode = [string]$request.release.manifest.minimumNode
    if ($minimumNode.Split('.').Length -eq 2) { $minimumNode += '.0' }
    $required = [Version]::Parse($minimumNode)
    if ([Version]::Parse($nodeVersion) -lt $required) { throw "Node.js $($request.release.manifest.minimumNode) or newer is required." }
    $drive = [IO.Path]::GetPathRoot($UpdateDir).TrimEnd('\').TrimEnd(':')
    $free = (Get-PSDrive -Name $drive -ErrorAction Stop).Free
    $minFree = [Math]::Max(6GB, ([long]$request.release.manifest.packageSize * 8))
    if ($free -lt $minFree) { throw 'There is not enough free disk space to stage and verify this update safely.' }

    Write-State 'running' 'compatibility' 'Checking Windows services, release compatibility and active tills' $null
    $runtime = Control-Server 'status'
    if ($runtime.activeWrites -gt 0 -or $runtime.activeSales -gt 0 -or $runtime.openShifts -gt 0) { throw 'A checkout request or till shift is active. The update has not started.' }
    $uploadDir = Read-EnvValue 'UPLOAD_DIR'
    if ($uploadDir -and -not [IO.Path]::IsPathRooted($uploadDir)) { $uploadDir = Join-Path (Join-Path $InstallDir 'server') $uploadDir }
    if ($uploadDir) {
      $uploadDir = [IO.Path]::GetFullPath($uploadDir).TrimEnd('\')
      if ($uploadDir -ieq $UpdateDir -or $uploadDir.StartsWith(($UpdateDir + '\'), [StringComparison]::OrdinalIgnoreCase) -or $UpdateDir.StartsWith(($uploadDir + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'The configured upload directory overlaps the protected update workspace.' }
    }
    [long]$uploadBytes = if ($uploadDir) { Get-DirectoryBytes $uploadDir } else { 0 }
    if ($free -lt ($minFree + $uploadBytes)) { throw 'There is not enough free space to retain a verified backup of uploaded files and stage the release.' }

    # A previous helper process may have stopped during download or staging. Those folders are
    # disposable because production has not been switched yet; backups and logs stay untouched.
    Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $backupRoot, $stageRoot, $dbBackupDir | Out-Null
    Write-State 'running' 'download' 'Getting the pinned Afey POS source commit' $null
    Download-Release $request.release $zipPath
    Write-State 'running' 'verify' 'Verifying source SHA-256 and archive structure' $null
    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($request.release.channel -ne 'commit' -and $actualHash -ne $request.release.manifest.packageSha256.ToLowerInvariant()) { throw 'The package checksum does not match the approved release manifest.' }
    if ($request.release.channel -eq 'commit') { Write-Log "Downloaded pinned commit archive SHA-256: $actualHash" }
    if ($request.release.channel -eq 'commit') {
      $archiveRoot = Join-Path $stageRoot 'source-archive'
      Expand-VerifiedArchive $zipPath $archiveRoot
      $repositoryFolders = @(Get-ChildItem -LiteralPath $archiveRoot -Directory)
      if ($repositoryFolders.Count -ne 1 -or $repositoryFolders[0].Name -ine "afeypos-$($request.release.commit)") { throw 'The source archive does not match the requested Afey POS commit.' }
      $stageApp = Join-Path $repositoryFolders[0].FullName 'AfeyPOS'
      if (-not (Test-Path -LiteralPath (Join-Path $stageApp 'package.json'))) { throw 'The pinned source commit does not contain the AfeyPOS application.' }
    } else {
      $stageApp = Join-Path $stageRoot 'app'
      Expand-VerifiedArchive $zipPath $stageApp
    }
    $stagedPackage = Get-Content -LiteralPath (Join-Path $stageApp 'package.json') -Raw | ConvertFrom-Json
    if ($stagedPackage.version -ne $request.release.version) { throw 'The package version does not match the approved release.' }
    if ($request.release.channel -eq 'commit') {
      if ($stagedPackage.name -ne 'afeypos') { throw 'The source commit package is not Afey POS.' }
      $releaseInfo = @{ appVersion = $request.release.version; tag = $request.release.tag; commitSha = $request.release.commit; channel = 'commit' } | ConvertTo-Json -Compress
      [IO.File]::WriteAllText((Join-Path $stageApp '.release.json'), $releaseInfo, [Text.UTF8Encoding]::new($false))
    } else {
      $embedded = Get-Content -LiteralPath (Join-Path $stageApp '.release.json') -Raw | ConvertFrom-Json
      if ($embedded.appVersion -ne $request.release.version -or $embedded.tag -ne $request.release.tag -or $embedded.commitSha -ine $request.release.commit -or $embedded.channel -ne $request.release.channel) { throw 'The archive contents do not match the approved release identity.' }
    }
    Write-State 'running' 'dependencies' 'Installing locked dependencies in the staging directory' $null
    Run-Npm $stageApp @('ci', '--no-audit', '--no-fund', '--loglevel=error')
    Run-Npm $stageApp @('run', 'build')
    if (-not (Test-Path (Join-Path $stageApp 'server\dist\server.js')) -or -not (Test-Path (Join-Path $stageApp 'web\dist\index.html'))) { throw 'The staged release is missing built server or web files.' }

    Write-State 'running' 'migrations' 'Checking backward-compatible database migration plan' $null 0 0 $backupRoot 'none'
    if (@($request.release.manifest.migrations).Count -ne 0) { throw 'The release requires a database migration that has not been approved for automatic execution.' }
    $migrationState = 'none'

    # Download and build while the POS is serving normally. The final drain window covers only
    # the consistent database backup, final config/upload copy, activation and health checks.
    $runtime = Control-Server 'status'
    if ($runtime.activeWrites -gt 0 -or $runtime.activeSales -gt 0 -or $runtime.openShifts -gt 0) { throw 'A checkout request or till shift became active during staging. The update was postponed.' }
    New-Item -ItemType File -Force -Path $maintenance | Out-Null
    try { $null = Control-Server 'drain'; $drained = $true }
    catch { Remove-Item -LiteralPath $maintenance -Force -ErrorAction SilentlyContinue; throw 'Afey POS could not enter maintenance mode. No update files were changed.' }
    $drainUntil = (Get-Date).AddSeconds(120)
    do {
      $runtime = Control-Server 'status'
      if ($runtime.activeWrites -eq 0 -and $runtime.activeSales -eq 0) { break }
      Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $drainUntil)
    if ($runtime.activeWrites -gt 0 -or $runtime.activeSales -gt 0) { throw 'A sale request did not finish before the maintenance timeout. The update was postponed.' }
    if ($runtime.openShifts -gt 0) { throw 'A till shift opened while the update was starting. The update was postponed.' }
    $null = Control-Server 'shutdown'
    $portText = Read-EnvValue 'PORT'; $port = if ($portText -match '^\d{2,5}$') { [int]$portText } else { 9999 }
    $stopped = $false
    for ($i = 0; $i -lt 120; $i++) {
      $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
      if (-not $listener) { $stopped = $true; break }
      Start-Sleep -Seconds 1
    }
    if (-not $stopped) { throw 'Afey POS did not stop gracefully. The application files were left untouched.' }

    Write-State 'running' 'backup' 'Creating a consistent MongoDB backup and preserving local configuration and uploads' $null
    $databaseBackup = Run-DatabaseBackup $dbBackupDir
    $envFile = Join-Path $InstallDir 'server\.env'
    $envBackup = Join-Path $backupRoot 'server.env'
    Copy-Item -LiteralPath $envFile -Destination $envBackup
    if ((Get-FileHash -LiteralPath $envFile -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $envBackup -Algorithm SHA256).Hash) { throw 'The server configuration backup could not be verified.' }
    Copy-Item -LiteralPath $envFile -Destination (Join-Path $stageApp 'server\.env') -Force
    if ((Get-FileHash -LiteralPath $envFile -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath (Join-Path $stageApp 'server\.env') -Algorithm SHA256).Hash) { throw 'The current server configuration was not preserved into staging.' }
    if ($uploadDir -and (Test-Path -LiteralPath $uploadDir)) {
      New-Item -ItemType Directory -Force -Path (Join-Path $backupRoot 'uploads') | Out-Null
      Get-ChildItem -LiteralPath $uploadDir -Force | Copy-Item -Destination (Join-Path $backupRoot 'uploads') -Recurse -Force
      $installPrefix = $InstallDir.TrimEnd('\') + '\'
      if ($uploadDir.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $uploadRelative = $uploadDir.Substring($installPrefix.Length)
        $stagedUploads = [IO.Path]::GetFullPath((Join-Path $stageApp $uploadRelative))
        if (-not $stagedUploads.StartsWith(([IO.Path]::GetFullPath($stageApp).TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'The configured upload directory is outside the staged application.' }
        New-Item -ItemType Directory -Force -Path $stagedUploads | Out-Null
        Get-ChildItem -LiteralPath $uploadDir -Force | Copy-Item -Destination $stagedUploads -Recurse -Force
      }
    }
    $versionFile = Join-Path $InstallDir '.release.json'
    if (Test-Path $versionFile) { Copy-Item -LiteralPath $versionFile -Destination (Join-Path $backupRoot '.release.json') }
    Write-Log "Verified database backup: $databaseBackup"
    Write-State 'running' 'backup' 'Backup verified' $null 0 0 $backupRoot

    Write-State 'running' 'activate' 'Activating the staged application' $null 0 0 $backupRoot $migrationState
    New-Item -ItemType File -Force -Path (Join-Path $stageApp 'server\.update-serving') | Out-Null
    Write-ActivationJournal $request $backupRoot $previousApp $failedApp
    Move-Item -LiteralPath $InstallDir -Destination $previousApp
    $activationStarted = $true
    Move-Item -LiteralPath $stageApp -Destination $InstallDir
    $newMaintenance = Join-Path $InstallDir 'server\.maintenance'
    New-Item -ItemType File -Force -Path $newMaintenance | Out-Null

    Write-State 'running' 'restart' 'Starting the updated Afey POS server' $null 0 0 $backupRoot $migrationState
    Start-POS
    Write-State 'running' 'health' 'Waiting for database and application health checks' $null 0 0 $backupRoot $migrationState
    if (-not (Wait-Health 180)) { throw 'The updated Afey POS server did not pass its health check.' }
    Remove-Item -LiteralPath (Join-Path $InstallDir 'server\.update-serving') -Force -ErrorAction Stop
    $null = Control-Server 'resume'
    Copy-InstalledRunner
    $completed = (Get-Date).ToUniversalTime().ToString('o')
    Write-Log 'Update activated and health checks passed.'
    Write-State 'succeeded' 'completed' 'Update completed and Afey POS health checks passed' 100 0 0 $backupRoot $migrationState 'not_needed' '' $completed
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
    Move-RequestToCompleted $request.runId
    Remove-ActivationJournal
  } catch {
    $failure = $_
    $message = [string]$failure.Exception.Message
    if ([string]::IsNullOrWhiteSpace($message)) { $message = [string]$failure.Exception.ToString() }
    if ([string]::IsNullOrWhiteSpace($message)) { $message = [string]$failure }
    $exceptionType = $failure.Exception.GetType().FullName
    Write-Log "Update failed ($exceptionType): $message"
    if ($failure.ScriptStackTrace) { Write-Log "PowerShell stack: $($failure.ScriptStackTrace)" }
    if ($activationStarted -and (Test-Path -LiteralPath $previousApp)) {
      try {
        Write-State 'running' 'rollback' 'Restoring the previous Afey POS version' $null 0 0 $backupRoot $migrationState 'not_started' $message
        if (-not (Stop-CurrentAfeyPOS)) { throw 'Afey POS did not stop gracefully. The application folders were left untouched.' }
        if (Test-Path -LiteralPath $InstallDir) { Move-Item -LiteralPath $InstallDir -Destination $failedApp -Force }
        Move-Item -LiteralPath $previousApp -Destination $InstallDir -Force
        New-Item -ItemType File -Force -Path (Join-Path $InstallDir 'server\.update-serving') | Out-Null
        Start-POS
        if (-not (Wait-Health 180)) { throw 'The previous version did not pass its rollback health check.' }
        Remove-Item -LiteralPath (Join-Path $InstallDir 'server\.update-serving') -Force -ErrorAction Stop
        $null = Control-Server 'resume'
        $completed = (Get-Date).ToUniversalTime().ToString('o')
        Write-State 'rolled_back' 'completed' 'Update failed; the previous Afey POS version was restored and health checks passed' 0 0 0 $backupRoot $migrationState 'succeeded' $message $completed
        Move-RequestToCompleted $request.runId
        Remove-ActivationJournal
      } catch {
        $rollbackError = [string]$_.Exception.Message
        Write-Log "Rollback failed: $rollbackError"
        Write-State 'rollback_failed' 'completed' 'Update failed and automatic rollback health checks failed. Keep the backup and logs for recovery.' 0 0 0 $backupRoot 'failed' 'failed' $rollbackError ((Get-Date).ToUniversalTime().ToString('o'))
      }
    } else {
      if ($drained) { Start-POS; try { $null = Control-Server 'resume' } catch { } }
      Write-State 'failed' 'completed' 'Update failed before activation; the installed version is unchanged' 0 0 0 $backupRoot $migrationState 'not_needed' $message ((Get-Date).ToUniversalTime().ToString('o'))
      Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
      Move-RequestToCompleted $request.runId
      Remove-ActivationJournal
    }
  } finally {
    if ($drained -and (Test-Path -LiteralPath $maintenance) -and -not $activationStarted) { Start-POS }
  }
}

try {
  if ($InstallDir -ieq $UpdateDir -or $UpdateDir.StartsWith(($InstallDir + '\'), [StringComparison]::OrdinalIgnoreCase) -or $InstallDir.StartsWith(($UpdateDir + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'The app directory and updater workspace must be separate sibling locations.' }
  Initialize-SigningKey
  if (-not (Recover-InterruptedActivation)) { throw 'Interrupted update recovery did not complete safely. No new update request was started.' }
  $maintenance = Join-Path $InstallDir 'server\.maintenance'
  if ((Test-Path -LiteralPath $maintenance) -and -not (Test-Path -LiteralPath (Join-Path $InstallDir 'server\.update-serving'))) {
    Write-Log 'Clearing an interrupted pre-activation maintenance marker.'
    Start-POS
    if (-not (Wait-Health 180)) { throw 'Afey POS could not recover from an interrupted pre-activation update. No new update request was started.' }
    $null = Control-Server 'resume'
  }
  $completedDir = Join-Path $RequestDir 'completed'
  New-Item -ItemType Directory -Force -Path $completedDir | Out-Null
  foreach ($file in (Get-ChildItem -LiteralPath $RequestDir -Filter '*.json' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime)) {
    if ($file.Name -notmatch '^[a-f0-9-]{36}\.json$') { continue }
    try {
      $request = Verify-Request $file.FullName
      Run-Update $request $file.FullName
    } catch {
      Write-Log "Rejected update request $($file.Name): $($_.Exception.Message)"
      Move-Item -LiteralPath $file.FullName -Destination $completedDir -Force -ErrorAction SilentlyContinue
      Move-Item -LiteralPath ($file.FullName + '.hmac') -Destination $completedDir -Force -ErrorAction SilentlyContinue
    }
  }
} catch { Write-Log "Updater startup failed: $($_.Exception.Message)" }
finally {
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
