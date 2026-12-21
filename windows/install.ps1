# primetime installer for Windows 10/11. Run windows\install.cmd (double-click) or:
#   powershell -ExecutionPolicy Bypass -File windows\install.ps1
# Safe to run again after unzipping a new version over the old one: settings and data are kept.
# Native tools (npm, winget) write progress to stderr, so failures are checked with $LASTEXITCODE instead.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Say($t) { Write-Host ''; Write-Host $t -ForegroundColor Cyan }
function Warn($t) { Write-Host $t -ForegroundColor Yellow }
function Ask($q, $default) {
  $a = Read-Host "$q [$default]"
  if ([string]::IsNullOrWhiteSpace($a)) { return $default } else { return $a.Trim() }
}
function YesNo($q, $defaultYes) {
  $d = 'y/N'; if ($defaultYes) { $d = 'Y/n' }
  $a = Read-Host "$q [$d]"
  if ([string]::IsNullOrWhiteSpace($a)) { return $defaultYes }
  return $a.Trim().ToLower().StartsWith('y')
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Have($cmd) { return [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function Fail($t) { Write-Host $t -ForegroundColor Red; exit 1 }
function Winget-Install($id, $what) {
  if (-not (Have 'winget')) { Fail "winget isn't available. Install $what yourself, then run this again." }
  Write-Host "Installing $what..."
  winget install --id $id -e --accept-package-agreements --accept-source-agreements --silent | Out-Host
  Refresh-Path
}
function Node-Ok {
  if (-not (Have 'node')) { return $false }
  $v = (node -v).TrimStart('v').Split('.')
  return ([int]$v[0] -gt 22) -or ([int]$v[0] -eq 22 -and [int]$v[1] -ge 13)
}

Write-Host 'primetime setup' -ForegroundColor Cyan
Write-Host "Installing from: $root"
if ($root -match '\\Downloads\\' -or $root -match '\\Temp\\') {
  Warn 'primetime will run from this folder. Downloads or Temp is easy to clean up by accident;'
  Warn 'consider moving the folder somewhere permanent (for example C:\primetime) and running this again.'
  if (-not (YesNo 'Continue here anyway?' $false)) { exit 1 }
}

# 1. Node.js and ffmpeg
Say '1/5  Checking Node.js and ffmpeg'
if (-not (Node-Ok)) { Winget-Install 'OpenJS.NodeJS.LTS' 'Node.js' }
if (-not (Node-Ok)) { Fail 'Node.js 22.13 or newer is needed. Close this window, open a new one and run the installer again.' }
Write-Host "node $(node -v)"
if (-not (Have 'ffmpeg')) { Winget-Install 'Gyan.FFmpeg' 'ffmpeg' }
if (Have 'ffmpeg') { Write-Host 'ffmpeg ok' } else { Warn 'ffmpeg not found yet; it is optional (PNG to JPEG for Instagram, video checks). Open a new window later and run primetime doctor.' }
$chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ }
if (-not $chrome) { Warn 'Google Chrome not found. Only needed for accounts that post through Chrome.' }

# 2. Packages
Say '2/5  Installing packages'
npm install --no-audit --no-fund | Out-Host
if ($LASTEXITCODE -ne 0) { Fail 'npm install failed (see above).' }
npm link --no-audit --no-fund *> $null
if ($LASTEXITCODE -eq 0) { Write-Host 'The primetime command is available in new terminal windows.' } else { Warn 'Could not add the primetime command; use: node bin\primetime.js <command>' }

# 3. Owner account (first time only)
Say '3/5  Your account'
$doctor = (node bin\primetime.js doctor 2>$null | Out-String)
if ($doctor -match 'none yet') {
  $email = Ask 'Your email (sign-in name)' 'aijacob@oldport.ae'
  $name = Ask 'Your name' 'Athul Iyju Jacob'
  $brand = Ask 'Brand name' 'Old Port'
  $tz = Ask 'Time zone' 'Asia/Dubai'
  node bin\primetime.js init --email $email --name $name --tz $tz --brand $brand
  if ($LASTEXITCODE -ne 0) { Fail 'Account setup failed (see above).' }
  Write-Host 'Keep the API key above for Claude Code. You can make new ones in the dashboard.'
} else {
  Write-Host 'Account already set up.'
}

# 4. Background running
Say '4/5  Running in the background'
Write-Host 'primetime has to be running to post. It can start:'
Write-Host '  A) when you sign in to Windows (no admin needed), or'
Write-Host '  B) when Windows starts, even before sign-in, so posts still go out after an overnight update restart (one admin prompt).'
$mode = Ask 'Choose A or B' 'B'
node bin\primetime.js stop *> $null
Start-Sleep -Seconds 2
if ($mode.ToUpper() -eq 'B') {
  node bin\primetime.js autostart --before-login
  if ($LASTEXITCODE -ne 0) { Warn 'The admin step was cancelled; using option A instead.'; node bin\primetime.js autostart }
} else {
  node bin\primetime.js autostart
}

$up = $false
for ($i = 0; $i -lt 30 -and -not $up; $i++) {
  Start-Sleep -Seconds 2
  try { $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri 'http://127.0.0.1:4100/healthz'; $up = $true } catch { }
}
if ($up) { Write-Host 'primetime is running.' } else { Warn "primetime didn't answer yet. Check $env:USERPROFILE\.primetime\primetime.log" }

$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'primetime.url'
Set-Content -Path $lnk -Value "[InternetShortcut]`r`nURL=http://localhost:4100/" -Encoding ASCII
Write-Host 'Added a primetime shortcut to your desktop.'

# 5. Public address
Say '5/5  Public address (primetime.oldport.ae)'
Write-Host 'Instagram and Threads images, TikTok and claude.ai need primetime reachable at a public HTTPS address.'
Write-Host 'This uses a free Cloudflare Tunnel. oldport.ae must already be on Cloudflare (see docs\run-on-windows.md).'
if (YesNo 'Set up the tunnel now?' $false) {
  & (Join-Path $PSScriptRoot 'setup-tunnel.ps1')
} else {
  Write-Host 'Later: double-click windows\setup-tunnel.cmd'
}

Say 'Done'
Write-Host 'Open http://localhost:4100 (or the desktop shortcut), sign in, and turn on two-step sign-in under Your account.'
Start-Process 'http://localhost:4100/'
