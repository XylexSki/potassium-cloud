# Links this Windows PC to your Potassium Cloud account and starts the tunnel.
#
# Run in PowerShell as administrator (don't paste this file into the window; run it):
#   powershell -ExecutionPolicy Bypass -File .\pair-windows.ps1 -Site https://cloud.example.com -MoonlightDir "C:\moonlight-web\package"
#
# What it does:
#   1. Makes a new SSH key in C:\ProgramData\PotassiumCloud (only SYSTEM and Administrators can read it).
#   2. Asks for the one-time code from the website, shows which account it belongs to, and links only after you type YES.
#   3. Sets moonlight-web-stream to listen on 127.0.0.1 only (nothing on your network can reach it).
#   4. Starts two background tasks at boot: moonlight-web-stream and an outbound SSH tunnel to the website.
# It opens no inbound firewall port and doesn't touch Sunshine's settings.

param(
  [Parameter(Mandatory = $true)][string]$Site,
  [Parameter(Mandatory = $true)][string]$MoonlightDir
)
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw "Open PowerShell with 'Run as administrator' and run this again." }

$Site = $Site.TrimEnd("/")
if ($Site -notmatch '^https://[A-Za-z0-9.-]+(:\d+)?$') { throw "-Site must look like https://cloud.example.com" }

$sshDir = Join-Path $env:SystemRoot "System32\OpenSSH"
$ssh = Join-Path $sshDir "ssh.exe"
$keygen = Join-Path $sshDir "ssh-keygen.exe"
if (-not (Test-Path $ssh)) { throw "OpenSSH Client is missing. Install it with: Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0" }

$webServer = Join-Path $MoonlightDir "web-server.exe"
if (-not (Test-Path $webServer)) { throw "web-server.exe not found in $MoonlightDir" }

# --- Key, in a folder only SYSTEM (S-1-5-18) and Administrators (S-1-5-32-544) can open.
$dir = Join-Path $env:ProgramData "PotassiumCloud"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
icacls $dir /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
$key = Join-Path $dir "tunnel_key"
Remove-Item -Force -ErrorAction SilentlyContinue $key, "$key.pub"   # a fresh key for every link
# Start-Process passes -N "" (empty passphrase) the same way in Windows PowerShell 5.1 and PowerShell 7.
$p = Start-Process -FilePath $keygen -ArgumentList "-q -t ed25519 -C potassium-cloud -f `"$key`" -N `"`"" -Wait -NoNewWindow -PassThru
if ($p.ExitCode -ne 0) { throw "ssh-keygen failed." }
$publicKey = (Get-Content "$key.pub" -Raw).Trim()

function Invoke-Pair($path, $body) {
  try {
    return Invoke-RestMethod -Method Post -Uri "$Site$path" -ContentType "application/json" -Body ($body | ConvertTo-Json) -UseBasicParsing
  } catch {
    $msg = $_.ErrorDetails.Message
    try { $msg = ($msg | ConvertFrom-Json).error } catch { }
    throw "The website said: $msg"
  }
}

# --- Link (the code is typed here, never put on the command line, so it isn't saved in history).
$code = Read-Host "Pairing code from the website"
$name = ($env:COMPUTERNAME -replace '[^A-Za-z0-9._-]', '')
if (-not $name) { $name = "windows-pc" }
$claim = Invoke-Pair "/api/pair/claim" @{ code = $code; name = $name; publicKey = $publicKey }
Write-Host ""
Write-Host "This PC ($($claim.name)) will be linked to the account: $($claim.account)" -ForegroundColor Cyan
Write-Host "Key fingerprint: $($claim.fingerprint)"
if ((Read-Host "Is that your account? Type YES to link") -cne "YES") { throw "Not linked. Make a new code on the website to try again." }
$cfg = Invoke-Pair "/api/pair/confirm" @{ claimToken = $claim.claimToken }

$t = $cfg.tunnel
if ($cfg.machineId -notmatch '^[a-z2-7]{24}$' -or $t.host -notmatch '^[A-Za-z0-9.-]{1,253}$' -or $t.user -notmatch '^[a-z_][a-z0-9_-]{0,31}$' -or
    "$($t.hostKey)" -notmatch '^ssh-ed25519 [A-Za-z0-9+/]{68}$' -or "$($t.port)" -notmatch '^\d{1,5}$' -or "$($t.remotePort)" -notmatch '^\d{1,5}$') {
  throw "The website sent settings this script doesn't trust (is TUNNEL_HOST_KEY set on the server?)."
}

# Pin the server's SSH key: the tunnel refuses to talk to any other server.
$known = Join-Path $dir "known_hosts"
$hostEntry = if ($t.port -eq 22) { $t.host } else { "[$($t.host)]:$($t.port)" }
[IO.File]::WriteAllText($known, "$hostEntry $($t.hostKey)`n")

# --- moonlight-web-stream: 127.0.0.1 only, this PC's path, and trust the user name the website sends.
Get-ScheduledTask -TaskName "moonlight-web-stream" -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-ScheduledTask -TaskName $_.TaskName; Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false   # old setup used this name
}
Get-ScheduledTask -TaskName "Potassium Cloud moonlight" -ErrorAction SilentlyContinue | Stop-ScheduledTask
Push-Location $MoonlightDir
try {
  if (-not (Test-Path "server\config.json")) { & $webServer config generate | Out-Null }
  $configPath = (Resolve-Path "server\config.json").Path
} finally { Pop-Location }
$config = Get-Content $configPath -Raw | ConvertFrom-Json
$settings = [ordered]@{
  bind_address = "127.0.0.1:8080"
  url_path_prefix = $cfg.pathPrefix
  session_cookie_secure = $true
  first_login_create_admin = $false
  forwarded_header = [pscustomobject]@{ username_header = $cfg.forwardedUserHeader; auto_create_missing_user = $true; ignore_case = $false }
}
foreach ($k in $settings.Keys) { $config.web_server | Add-Member -NotePropertyName $k -NotePropertyValue $settings[$k] -Force }
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 20))   # no BOM: moonlight-web-stream can't read one

# --- Tunnel runner: reconnects every 10 seconds if the connection drops.
$runner = Join-Path $dir "tunnel.ps1"
$runnerText = @"
while (`$true) {
  & "$ssh" -N -T -i "$key" -p $($t.port) -o IdentitiesOnly=yes -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$known" -R "127.0.0.1:$($t.remotePort):127.0.0.1:8080" "$($t.user)@$($t.host)"
  Start-Sleep -Seconds 10
}
"@
[IO.File]::WriteAllText($runner, $runnerText)
# Windows OpenSSH refuses a key whose owner or access is loose: make Administrators the owner of everything here.
icacls $dir /setowner "*S-1-5-32-544" /T | Out-Null

function Add-StartupTask($taskName, $exe, $arguments, $workDir) {
  Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Stop-ScheduledTask
  $actionArgs = @{ Execute = $exe; WorkingDirectory = $workDir }
  if ($arguments) { $actionArgs.Argument = $arguments }
  $action = New-ScheduledTaskAction @actionArgs
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $taskName
}
Add-StartupTask "Potassium Cloud moonlight" $webServer $null $MoonlightDir
Add-StartupTask "Potassium Cloud tunnel" "powershell.exe" "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`"" $dir

Write-Host ""
Write-Host "Done. This PC should show as Online on the website within a minute." -ForegroundColor Green
Write-Host "First time only: on this PC, open it from the website, click the PC, and type the PIN it shows into Sunshine (https://localhost:47990 > PIN)."
Write-Host "Keep Sunshine's web page private: don't forward ports 47984-48010 or 47990 on your router."
