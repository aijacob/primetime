// Running primetime in the background on Windows: a hidden PowerShell runner that keeps primetime
// (and the Cloudflare tunnel, if set up) alive, keeps the PC from sleeping while it runs, and starts
// either when you sign in (Startup folder, no admin) or when Windows starts (scheduled task, admin once).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { config, paths, ensureHome } from './config.js';

export const winPaths = {
  runner: path.join(paths.home, 'run-hidden.ps1'),
  task: path.join(paths.home, 'install-task.ps1'),
  pid: path.join(paths.home, 'runner.pid'),
  log: path.join(paths.home, 'primetime.log'),
  tunnelConfig: path.join(paths.home, 'cloudflared.yml'),
  tunnelLog: path.join(paths.home, 'tunnel.log'),
  tunnelExe: path.join(paths.home, 'cloudflared.path'),
  startupLnk: path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'primetime.lnk'),
};

const q = (s) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell single-quoted literal

export function runnerScript({ node = process.execPath, cli, home = paths.home, port = config.port, keepAwake = true } = {}) {
  return `# primetime background runner, written by "primetime autostart". Safe to delete; run autostart again to recreate.
# Keeps primetime and the Cloudflare tunnel (if set up) running, restarts them if they stop,
# and keeps Windows from going to sleep on its own while it runs (the screen can still turn off).
$ErrorActionPreference = 'Continue'
$node = ${q(node)}
$cli = ${q(cli)}
$ptHome = ${q(home)}
$port = ${Number(port)}
$keepAwake = $${keepAwake ? 'true' : 'false'}
$log = Join-Path $ptHome 'primetime.log'
$tunnelConfig = Join-Path $ptHome 'cloudflared.yml'
$tunnelLog = Join-Path $ptHome 'tunnel.log'

Set-Content -Path (Join-Path $ptHome 'runner.pid') -Value $PID
if ($keepAwake) {
  Add-Type -Namespace PrimeTime -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
  [void][PrimeTime.Power]::SetThreadExecutionState([uint32]2147483649)  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED
}

function Test-Up {
  try { $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri "http://127.0.0.1:$port/healthz"; return $true } catch { return $false }
}

function Start-App {
  foreach ($f in @($log, $tunnelLog)) {
    if ((Test-Path $f) -and ((Get-Item $f).Length -gt 10MB)) { Move-Item -Force $f "$f.1" }
  }
  $line = '/s /c ""' + $node + '" "' + $cli + '" start --no-open --home "' + $ptHome + '" >> "' + $log + '" 2>&1"'
  return Start-Process -FilePath 'cmd.exe' -ArgumentList $line -WindowStyle Hidden -PassThru
}

function Start-Tunnel {
  if (-not (Test-Path $tunnelConfig)) { return $null }
  $cfExe = $null
  $cfPathFile = Join-Path $ptHome 'cloudflared.path'
  if (Test-Path $cfPathFile) { $cfExe = (Get-Content -Raw $cfPathFile).Trim() }
  if (-not $cfExe -or -not (Test-Path $cfExe)) {
    $cf = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cf) { $cfExe = $cf.Source }
  }
  if (-not $cfExe) { return $null }
  if (Get-Process -Name cloudflared -ErrorAction SilentlyContinue) { return $null }  # one tunnel is enough
  return Start-Process -FilePath $cfExe -ArgumentList @('tunnel', '--config', ('"' + $tunnelConfig + '"'), '--logfile', ('"' + $tunnelLog + '"'), 'run') -WindowStyle Hidden -PassThru
}

$app = $null
$tunnel = $null
while ($true) {
  if ((-not $app -or $app.HasExited) -and -not (Test-Up)) { $app = Start-App }
  if (-not $tunnel -or $tunnel.HasExited) { $tunnel = Start-Tunnel }
  Start-Sleep -Seconds 15
}
`;
}

// Registers a task that starts the runner when Windows starts, before anyone signs in (S4U: no password stored).
export function taskScript() {
  return `# Registers primetime to start with Windows, before sign-in. Run as administrator, written by "primetime autostart --before-login".
param([Parameter(Mandatory = $true)][string]$User, [Parameter(Mandatory = $true)][string]$Runner)
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $Runner + '"')
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'primetime' -Description 'primetime social media scheduler' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host 'primetime will now start with Windows, even before you sign in.'
`;
}

const ps = (args, opts = {}) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { stdio: 'inherit', windowsHide: true, ...opts });

export function writeRunner({ cli, keepAwake = true } = {}) {
  ensureHome();
  fs.writeFileSync(winPaths.runner, '\ufeff' + runnerScript({ cli, keepAwake }), 'utf8'); // BOM: Windows PowerShell reads non-ASCII paths right
  return winPaths.runner;
}

export function installStartupShortcut() {
  const cmd = [
    '$s = (New-Object -ComObject WScript.Shell).CreateShortcut(' + q(winPaths.startupLnk) + ')',
    '$s.TargetPath = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
    '$s.Arguments = ' + q(`-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${winPaths.runner}"`),
    '$s.WindowStyle = 7',
    '$s.Description = ' + q('primetime social media scheduler'),
    '$s.Save()',
  ].join('; ');
  ps(['-Command', cmd]);
}

export function installBeforeLogin() {
  fs.writeFileSync(winPaths.task, '\ufeff' + taskScript(), 'utf8');
  const user = `${process.env.USERDOMAIN || process.env.COMPUTERNAME}\\${process.env.USERNAME}`;
  // One UAC prompt for this step only; the rest of primetime runs as you, without admin rights.
  const inner = `-NoProfile -ExecutionPolicy Bypass -File "${winPaths.task}" -User "${user}" -Runner "${winPaths.runner}"`;
  ps(['-Command', `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList ${q(inner)}; exit $p.ExitCode`]);
  removeStartupShortcut();
}

export function removeStartupShortcut() { fs.rmSync(winPaths.startupLnk, { force: true }); }

export function removeTask() {
  try { execFileSync('schtasks', ['/Query', '/TN', 'primetime'], { stdio: 'ignore', windowsHide: true }); } catch { return false; }
  const inner = '/Delete /TN primetime /F';
  ps(['-Command', `$p = Start-Process schtasks.exe -Verb RunAs -Wait -PassThru -ArgumentList ${q(inner)}; exit $p.ExitCode`]);
  return true;
}

export function startBackground() {
  const c = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', winPaths.runner], { detached: true, stdio: 'ignore', windowsHide: true });
  c.unref();
}

// Stops the runner and everything it started (primetime, cloudflared).
export function stopBackground() {
  if (!fs.existsSync(winPaths.pid)) return false;
  const pid = Number(fs.readFileSync(winPaths.pid, 'utf8').trim());
  fs.rmSync(winPaths.pid, { force: true });
  if (!pid) return false;
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; }
}
