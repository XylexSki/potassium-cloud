# Sets up this Windows PC to host Potassium Cloud on your domain:
# HTTPS with Caddy, and moonlight-web-stream, the site and Caddy all starting with Windows.
#
# Don't paste this file into PowerShell: run it with this one line, in PowerShell as Administrator, from the potassium-cloud folder:
#   powershell -ExecutionPolicy Bypass -File .\setup-windows.ps1 -Domain gaming.yourdomain.com -Moonlight "C:\path\to\package"
# -Moonlight is the folder that has web-server.exe in it. Running it again is safe.
param(
  [Parameter(Mandatory)] [string] $Domain,
  [Parameter(Mandatory)] [string] $Moonlight
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue" # the progress bar makes downloads very slow in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw "Run this in PowerShell as Administrator." }
if ($Domain -notmatch '^[A-Za-z0-9.-]+$') { throw "Give the domain only, like gaming.yourdomain.com (no https:// or slashes)." }
$site = $PSScriptRoot
$webServer = Join-Path $Moonlight "web-server.exe"
if (-not (Test-Path $webServer)) { throw "web-server.exe is not in $Moonlight" }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "Node.js is not installed. Install it from https://nodejs.org, then open a new PowerShell window." }
$caddyDir = "C:\caddy"
$caddy = Join-Path $caddyDir "caddy.exe"
$caddyfile = Join-Path $caddyDir "Caddyfile"

Write-Host "Stopping anything this script started before..."
Stop-Service caddy -ErrorAction SilentlyContinue
Stop-ScheduledTask "moonlight-web-stream" -ErrorAction SilentlyContinue
Stop-ScheduledTask "Potassium Cloud" -ErrorAction SilentlyContinue
Start-Sleep 2
foreach ($port in 80, 443, 3040, 8080) {
  $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $owner = (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue).ProcessName
    throw "Port $port is in use by '$owner' (process $($listener.OwningProcess)). Close that program, then run this again."
  }
}

Write-Host "Setting up moonlight-web-stream's config..."
Push-Location $Moonlight
if (-not (Test-Path "server\config.json")) { & $webServer config generate | Out-Null }
Pop-Location
$configPath = Join-Path $Moonlight "server\config.json"
$config = Get-Content $configPath -Raw | ConvertFrom-Json
$config.web_server.bind_address = "127.0.0.1:8080"   # only this PC can reach it; visitors come in through Caddy
$config.web_server.url_path_prefix = "/moonlight"
$config.web_server.session_cookie_secure = $true
# WriteAllText saves without a BOM, which moonlight-web-stream can't read.
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 20))

Write-Host "Installing the site's packages..."
Push-Location $site
npm.cmd install --omit=dev   # npm.cmd, not npm: Windows' script policy can block npm.ps1
if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
Pop-Location

function Add-StartupTask($name, $exe, $arguments, $dir) {
  $actionArgs = @{ Execute = $exe; WorkingDirectory = $dir }
  if ($arguments) { $actionArgs.Argument = $arguments }
  $action = New-ScheduledTaskAction @actionArgs
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
  # No time limit: by default Windows stops a task after 3 days.
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $name
}
Write-Host "Making moonlight-web-stream and the site start with Windows..."
Add-StartupTask "moonlight-web-stream" $webServer $null $Moonlight
Add-StartupTask "Potassium Cloud" $node "server.js" $site

Write-Host "Setting up Caddy (HTTPS)..."
New-Item -ItemType Directory -Force $caddyDir | Out-Null
if (-not (Test-Path $caddy)) {
  $release = Invoke-RestMethod "https://api.github.com/repos/caddyserver/caddy/releases/latest"
  $asset = $release.assets | Where-Object { $_.name -like "caddy_*_windows_amd64.zip" } | Select-Object -First 1
  if (-not $asset) { throw "Couldn't find Caddy's Windows download. Download it from https://caddyserver.com/download, save it as $caddy, then run this again." }
  $zip = Join-Path $env:TEMP $asset.name
  Invoke-WebRequest $asset.browser_download_url -OutFile $zip -UseBasicParsing
  Expand-Archive $zip -DestinationPath $caddyDir -Force
  Remove-Item $zip
}
[IO.File]::WriteAllText($caddyfile, "$Domain {`n`treverse_proxy 127.0.0.1:3040`n}`n")
if (-not (Get-Service caddy -ErrorAction SilentlyContinue)) {
  sc.exe create caddy start= auto binPath= "$caddy run --config $caddyfile" | Out-Null
}
Start-Service caddy

if (-not (Get-NetFirewallRule -DisplayName "Potassium Cloud (Caddy)" -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName "Potassium Cloud (Caddy)" -Direction Inbound -Protocol TCP -LocalPort 80, 443 -Action Allow | Out-Null
}

# A sleeping PC can't be reached from outside.
powercfg /change standby-timeout-ac 0

# The address Windows really uses to reach the internet, not a VPN adapter's. Sends nothing.
$localIp = (Find-NetRoute -RemoteIPAddress 1.1.1.1 | Select-Object -First 1).IPAddress
Write-Host ""
Write-Host "Done. Everything now starts with Windows." -ForegroundColor Green
Write-Host "Left for you:"
Write-Host "  1. In your router, forward TCP ports 80 and 443 to this PC: $localIp"
Write-Host "  2. Point $Domain at your public IP (shown on whatismyip.com)"
Write-Host "  3. Run: Restart-Service caddy   (so Caddy gets its HTTPS certificate now)"
Write-Host "  4. On your phone with Wi-Fi off, open https://$Domain"
