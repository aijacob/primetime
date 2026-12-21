# Puts primetime on a public HTTPS address (default primetime.oldport.ae) with a free Cloudflare Tunnel.
# Needs: the domain already on Cloudflare (docs\run-on-windows.md, part 2) and primetime installed.
# Run windows\setup-tunnel.cmd, or: powershell -ExecutionPolicy Bypass -File windows\setup-tunnel.ps1 [-Hostname primetime.oldport.ae]
param(
  [string]$Hostname = 'primetime.oldport.ae',
  [string]$TunnelName = 'primetime',
  [int]$Port = 4100
)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $root 'bin\primetime.js'
$ptHome = Join-Path $env:USERPROFILE '.primetime'
$cfDir = Join-Path $env:USERPROFILE '.cloudflared'
$zone = ($Hostname -split '\.', 2)[1]
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Say($t) { Write-Host ''; Write-Host $t -ForegroundColor Cyan }
function Warn($t) { Write-Host $t -ForegroundColor Yellow }
function Fail($t) { Write-Host $t -ForegroundColor Red; exit 1 }
function Have($cmd) { return [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Set-EnvLine($file, $key, $value) {
  $lines = @()
  if (Test-Path $file) { $lines = @([IO.File]::ReadAllLines($file)) }
  $done = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if (-not $done -and $lines[$i] -match "^\s*#?\s*$key=") { $lines[$i] = "$key=$value"; $done = $true }
    elseif ($done -and $lines[$i] -match "^\s*$key=") { $lines[$i] = "# $($lines[$i])" }
  }
  if (-not $done) { $lines += "$key=$value" }
  [IO.File]::WriteAllLines($file, [string[]]$lines, $utf8)
}

if (-not (Test-Path $cli)) { Fail "Run this from the primetime folder (couldn't find $cli)." }
if (-not (Test-Path (Join-Path $ptHome 'primetime.db'))) { Fail 'Install primetime first: windows\install.cmd' }

# 1. Is the domain on Cloudflare?
Say "1/6  Checking that $zone uses Cloudflare"
$ns = @(Resolve-DnsName -Name $zone -Type NS -ErrorAction SilentlyContinue | Where-Object { $_.NameHost } | ForEach-Object { $_.NameHost })
if (($ns -join ' ') -match 'cloudflare') {
  Write-Host "ok: $($ns -join ', ')"
} else {
  Warn "$zone isn't on Cloudflare's nameservers yet (now: $($ns -join ', '))."
  Warn 'Do part 2 of docs\run-on-windows.md first (add the domain to Cloudflare, switch nameservers), then run this again.'
  $a = Read-Host 'Continue anyway? [y/N]'
  if (-not $a.ToLower().StartsWith('y')) { exit 1 }
}

# 2. cloudflared
Say '2/6  Cloudflare connector (cloudflared)'
if (-not (Have 'cloudflared')) {
  if (-not (Have 'winget')) { Fail 'Install cloudflared from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ and run this again.' }
  winget install --id Cloudflare.cloudflared -e --accept-package-agreements --accept-source-agreements --silent | Out-Host
  Refresh-Path
}
$cf = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cf) { Fail 'cloudflared was installed but is not on PATH yet. Open a new window and run this again.' }
Write-Host (& $cf --version)

# 3. Sign in to Cloudflare (once)
Say '3/6  Cloudflare sign-in'
if (Test-Path (Join-Path $cfDir 'cert.pem')) {
  Write-Host 'Already signed in.'
} else {
  Write-Host "A browser window opens. Sign in to Cloudflare, click $zone, then Authorize."
  & $cf tunnel login
  if (-not (Test-Path (Join-Path $cfDir 'cert.pem'))) { Fail 'Cloudflare sign-in did not finish.' }
}

# 4. The tunnel
Say "4/6  Tunnel '$TunnelName'"
function Find-Tunnel {
  $json = (& $cf tunnel list --output json 2>$null | Out-String).Trim()
  if (-not $json -or $json -eq 'null') { return $null }
  $all = $json | ConvertFrom-Json
  foreach ($x in $all) { if ($x.name -eq $TunnelName) { return $x } }
  return $null
}
$t = Find-Tunnel
if (-not $t) {
  & $cf tunnel create $TunnelName | Out-Host
  $t = Find-Tunnel
}
if (-not $t) { Fail 'Could not create the tunnel (see above).' }
$cred = Join-Path $cfDir "$($t.id).json"
if (-not (Test-Path $cred)) {
  Fail "Tunnel '$TunnelName' already exists, but its key file isn't on this PC ($cred). Delete it in the Cloudflare dashboard (Zero Trust, Networks, Tunnels) or run this with -TunnelName primetime2."
}
Write-Host "Tunnel id $($t.id)"

# 5. DNS record and config
Say "5/6  Pointing $Hostname at this PC"
& $cf tunnel route dns --overwrite-dns $TunnelName $Hostname | Out-Host
if ($LASTEXITCODE -ne 0) { Fail "Could not create the DNS record. In Cloudflare, delete any record named '$(($Hostname -split '\.')[0])' and run this again." }

$yml = @"
tunnel: $($t.id)
credentials-file: '$($cred.Replace("'", "''"))'
no-autoupdate: true
ingress:
  - hostname: $Hostname
    service: http://127.0.0.1:$Port
  - service: http_status:404
"@
[IO.File]::WriteAllText((Join-Path $ptHome 'cloudflared.yml'), $yml, $utf8)
[IO.File]::WriteAllText((Join-Path $ptHome 'cloudflared.path'), $cf, $utf8)

$envFile = Join-Path $ptHome '.env'
Set-EnvLine $envFile 'PRIMETIME_PUBLIC_URL' "https://$Hostname"
Set-EnvLine $envFile 'PRIMETIME_TRUST_PROXY' 'cloudflare'
Write-Host "Saved. primetime now calls itself https://$Hostname"

# 6. Restart and check from outside
Say '6/6  Restarting primetime with the tunnel'
node $cli restart
$ok = $false
for ($i = 0; $i -lt 40 -and -not $ok; $i++) {
  Start-Sleep -Seconds 3
  try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 8 -Uri "https://$Hostname/healthz"; $ok = $r.StatusCode -eq 200 } catch { }
}
if ($ok) {
  Say "primetime is reachable at https://$Hostname"
} else {
  Warn "https://$Hostname isn't answering yet. New DNS records can take a few minutes to reach your network."
  Warn "Check $ptHome\tunnel.log, or try again from your phone on mobile data."
}
Write-Host ''
Write-Host 'Use these redirect URLs in each platform''s developer app:'
foreach ($p in 'meta', 'threads', 'x', 'linkedin', 'tiktok', 'youtube', 'pinterest', 'reddit') { Write-Host "  https://$Hostname/oauth/callback/$p" }
Write-Host ''
Write-Host "claude.ai custom connector: https://$Hostname/mcp"
