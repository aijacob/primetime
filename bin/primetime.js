#!/usr/bin/env node
// primetime — schedule social posts for the long haul, posted at the hours your audience is actually there.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`primetime needs Node.js 22.13 or newer (you have ${process.versions.node}). Get it from https://nodejs.org`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv.shift() : 'help';
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  } else pos.push(a);
}
if (flags.port) process.env.PRIMETIME_PORT = flags.port;
if (flags.home) process.env.PRIMETIME_HOME = flags.home;

const { config, paths, ensureHome } = await import('../src/config.js');

async function prompt(q, hidden = false) {
  const rl = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => { if (s.includes(q)) process.stdout.write(s); };
  const ans = await new Promise((r) => rl.question(q, r));
  rl.close();
  if (hidden) process.stdout.write('\n');
  return ans.trim();
}

function openUrl(u) {
  import('node:child_process').then(({ spawn }) => {
    const c = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : process.platform === 'darwin' ? ['open', [u]] : ['xdg-open', [u]];
    spawn(c[0], c[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  });
}

const table = (rows) => {
  if (!rows.length) return console.log('(nothing)');
  const keys = Object.keys(rows[0]);
  const w = keys.map((k) => Math.min(60, Math.max(k.length, ...rows.map((r) => String(r[k] ?? '').length))));
  console.log(keys.map((k, i) => k.padEnd(w[i])).join('  '));
  for (const r of rows) console.log(keys.map((k, i) => String(r[k] ?? '').slice(0, 60).padEnd(w[i])).join('  '));
};

const HELP = `primetime ${(await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8').match(/"version": "([^"]+)"/)[1]}

  primetime init                     set up ~/.primetime: owner account, time zone, API key  [--email --name --password --tz --brand]
  primetime start                    dashboard + scheduler + MCP endpoint   [--no-browser] [--no-worker] [--port 4100]
  primetime mcp                      MCP over stdio for Claude Code / Claude Desktop
  primetime accounts                 list connected accounts
  primetime connect <provider>       open the sign-in flow (meta, threads, x, linkedin, tiktok, youtube, reddit)
  primetime post "text" --to x,linkedin [--media a.jpg,b.mp4] [--at "2026-12-24 19:30" | --best | --now | --queue]
                                     [--title ..] [--subreddit ..] [--first-comment ..] [--approval required]
  primetime queue [--days 14] [--status scheduled,queued]
  primetime best <account>           best upcoming times, e.g. primetime best instagram:oldport
  primetime insights [account]       what's working
  primetime import calendar.csv      bulk-load a content calendar [--dry-run] [--approval required]
  primetime browser login <platform> sign in once in primetime's Chrome profile (for Chrome-driven accounts)
  primetime apikey [--email x] [--read]  new API key for Claude Code / scripts
  primetime user list|add|reset-password manage sign-ins (reset also unlocks; --clear-2fa if a phone is lost)
  primetime autostart                run in the background from sign-in (Windows) [--before-login] [--allow-sleep] [--off]
                                     (prints launchd/systemd setup on macOS/Linux)
  primetime stop | restart           stop or restart the background primetime (Windows)
  primetime pause [reason] | resume  stop everything from going out, and start again
  primetime report [--brand x] [--days 30] [--out file.html]  printable results report
  primetime backup                   copy the database and its key [--dir path] [--keep 14] [--media]
  primetime restore --from <folder>  put a backup back (stop primetime first) [--media]
  primetime doctor                   check the setup

Data lives in ${paths.home} (override with PRIMETIME_HOME).`;

async function main() {
  switch (cmd) {
    case 'help': case '--help': case '-h': return console.log(HELP);

    case 'init': {
      ensureHome();
      const fs = await import('node:fs');
      const auth = await import('../src/auth.js');
      const { ensureDefaultProject, updateProject } = await import('../src/accounts.js');
      const { isValidTz } = await import('../src/time.js');
      if (!fs.existsSync(paths.env)) { fs.copyFileSync(new URL('../.env.example', import.meta.url), paths.env); try { fs.chmodSync(paths.env, 0o600); } catch { /* Windows */ } }
      (await import('../src/crypto.js')).encrypt('key-check'); // create the encryption key now so the first backup has it
      const tz = typeof flags.tz === 'string' ? flags.tz : config.defaultTz;
      if (!isValidTz(tz)) throw new Error(`Unknown time zone ${tz}`);
      const p = ensureDefaultProject();
      updateProject(p.id, { timezone: tz, ...(typeof flags.brand === 'string' ? { name: flags.brand } : {}) });
      let owner = auth.listUsers().find((u) => u.role === 'owner');
      if (!owner) {
        const email = typeof flags.email === 'string' ? flags.email : await prompt('Your email (sign-in name): ');
        const name = typeof flags.name === 'string' ? flags.name : email.split('@')[0];
        const pw = typeof flags.password === 'string' ? flags.password : await prompt('Password (10+ characters): ', true);
        owner = auth.publicUser(auth.createUser({ email, name, password: pw, role: 'owner' }));
      }
      const key = auth.createApiKey(auth.getUser(owner.id), { name: 'Claude Code (init)', scope: 'write' }).key;
      console.log(`\nSet up in ${paths.home}
  owner         ${owner.email}
  time zone     ${tz}
  config file   ${paths.env}   (platform app keys, public URL)
  API key       ${key}
                (Claude Code: claude mcp add --transport http primetime ${config.publicUrl}/mcp --header "Authorization: Bearer ${key}")

Next: ${/localhost/.test(config.publicUrl) ? `primetime start   then sign in at ${config.localUrl}` : `sign in at ${config.publicUrl}, or ${config.localUrl} on this computer (start primetime first if it isn't running)`}`);
      return;
    }

    case 'user': {
      const auth = await import('../src/auth.js');
      const sub = pos[0];
      if (sub === 'list' || !sub) return table(auth.listUsers().map((u) => ({ email: u.email, role: u.role, '2fa': u.totp_enabled ? 'on' : 'off', disabled: u.disabled ? 'yes' : '', last_login: (u.last_login_at || '').slice(0, 16) })));
      if (sub === 'add') {
        const email = flags.email || await prompt('Email: ');
        const pw = typeof flags.password === 'string' ? flags.password : await prompt('Password (10+ characters): ', true);
        const u = auth.createUser({ email, name: flags.name, password: pw, role: flags.role || 'editor' });
        return console.log(`Added ${u.email} as ${u.role}.`);
      }
      if (sub === 'reset-password') {
        const email = flags.email || await prompt('Email: ');
        const pw = typeof flags.password === 'string' ? flags.password : await prompt('New password (10+ characters): ', true);
        auth.adminResetPassword(email, pw, { clear2fa: !!flags['clear-2fa'] });
        return console.log(`Password reset for ${email}; all their sessions were signed out${flags['clear-2fa'] ? ' and two-step sign-in was turned off' : ''}.`);
      }
      throw new Error('Usage: primetime user [list | add --email x --role editor | reset-password --email x [--clear-2fa]]');
    }

    case 'start': {
      ensureHome();
      const { createServer, listen } = await import('../src/server.js');
      const { Worker } = await import('../src/worker.js');
      const { ensureDefaultProject } = await import('../src/accounts.js');
      ensureDefaultProject();
      const worker = flags['no-worker'] ? null : new Worker({ browser: !flags['no-browser'] && !process.env.PRIMETIME_NO_BROWSER }).start();
      await listen(createServer({ worker }));
      if (!flags['no-open'] && process.stdout.isTTY && !process.env.PRIMETIME_NO_OPEN) openUrl(config.localUrl);
      const stop = async () => {
        worker?.stop();
        try { const db = await import('../src/db.js'); if (worker) db.setSetting('worker_heartbeat', null); db.closeDb(); } catch { /* exiting anyway */ }
        process.exit(0);
      };
      // A bug in one request or job must never take the scheduler down with it.
      process.on('unhandledRejection', (e) => console.error('unhandled:', e?.stack || e));
      process.on('SIGINT', stop); process.on('SIGTERM', stop);
      return;
    }

    case 'mcp': {
      const { serveStdio } = await import('../src/mcp.js');
      const { Worker, workerAlive } = await import('../src/worker.js');
      const { ensureDefaultProject } = await import('../src/accounts.js');
      ensureDefaultProject();
      serveStdio();
      // If no "primetime start" is running, publish from here so scheduled posts still go out while Claude is open.
      if (!flags['no-worker'] && !workerAlive()) new Worker({ browser: false }).start();
      return;
    }

    case 'accounts': {
      const { listAccounts } = await import('../src/accounts.js');
      return table(listAccounts().map((a) => ({ id: a.id, account: `${a.platform}:${a.handle}`, via: a.driver, status: a.status, tz: a.tz, per_day: a.cadence_per_day, expires: (a.token_expires_at || '').slice(0, 10) })));
    }

    case 'connect': {
      const provider = pos[0];
      if (!provider) throw new Error('Which one? meta (Facebook + Instagram), threads, x, linkedin, tiktok, youtube, reddit. Bluesky: use the dashboard (app password).');
      const u = `${config.localUrl}/connect/${provider}`;
      console.log(`Opening ${u}\n(primetime start must be running and you must be signed in to the dashboard.)`);
      openUrl(u);
      return;
    }

    case 'post': {
      const { createPost } = await import('../src/service.js');
      const { fmtLocal } = await import('../src/time.js');
      const tz = (await import('../src/accounts.js')).ensureDefaultProject().timezone;
      const text = pos.join(' ');
      const when = flags.now ? 'now' : flags.best ? 'best' : flags.at || 'queue';
      const options = {};
      for (const k of ['title', 'subreddit', 'link']) if (flags[k]) options[k] = flags[k];
      if (flags['first-comment']) options.first_comment = flags['first-comment'];
      const p = await createPost({ text, platforms: String(flags.to || '').split(',').filter(Boolean), media: flags.media ? String(flags.media).split(',') : [], when, options, approval: flags.approval, campaign: flags.campaign, source: 'cli', format: flags.format });
      table(p.targets.map((t) => ({ target: t.id, account: `${t.platform}:${t.handle}`, status: t.status, at: fmtLocal(t.scheduled_at, tz) })));
      for (const [k, v] of Object.entries(p.lint || {})) for (const w of [...v.warnings, ...v.tips]) console.log(`  ${k}: ${w}`);
      const { workerAlive } = await import('../src/worker.js');
      if (!workerAlive()) console.log('\nNote: no primetime worker is running. Start one with "primetime start" so this goes out.');
      return;
    }

    case 'queue': {
      const { listTargets } = await import('../src/service.js');
      const { fmtLocal } = await import('../src/time.js');
      const tz = (await import('../src/accounts.js')).ensureDefaultProject().timezone;
      const days = +(flags.days || 14);
      const rows = listTargets({ status: flags.status ? String(flags.status).split(',') : ['pending_approval', 'queued', 'scheduled', 'needs_attention', 'failed'], to: new Date(Date.now() + days * 864e5) });
      return table(rows.map((t) => ({ when: t.scheduled_at ? fmtLocal(new Date(t.scheduled_at), tz) : '', account: `${t.platform}:${t.handle}`, status: t.status, text: t.text.replace(/\s+/g, ' ').slice(0, 50), error: t.last_error || '' })));
    }

    case 'best': {
      const { resolveAccounts } = await import('../src/accounts.js');
      const { bestTimes } = await import('../src/optimizer.js');
      for (const a of resolveAccounts([pos[0] || 'all'])) {
        console.log(`\n${a.platform}:${a.handle} (audience time ${a.tz})`);
        table(bestTimes(a, { days: +(flags.days || 7), count: +(flags.count || 8) }));
      }
      return;
    }

    case 'insights': {
      const { resolveAccounts } = await import('../src/accounts.js');
      const { accountInsights } = await import('../src/analytics.js');
      for (const a of resolveAccounts([pos[0] || 'all'])) {
        const i = await accountInsights(a.id);
        console.log(`\n${a.platform}:${a.handle} · ${i.measured_posts} measured posts`);
        i.recommendations.forEach((r) => console.log('  • ' + r));
      }
      return;
    }

    case 'import': {
      const fs = await import('node:fs');
      const { importCsv } = await import('../src/service.js');
      const out = await importCsv(fs.readFileSync(pos[0], 'utf8'), { dryRun: !!flags['dry-run'], approval: flags.approval, project: flags.project });
      console.log(`${flags['dry-run'] ? 'Checked' : 'Imported'} ${out.imported}, failed ${out.failed}`);
      out.results.filter((r) => !r.ok).forEach((r) => console.log(`  row ${r.row}: ${r.error}`));
      return;
    }

    case 'browser': {
      if (pos[0] !== 'login' || !pos[1]) throw new Error('Usage: primetime browser login <platform>');
      const { openLogin, browserContext } = await import('../src/browser/driver.js');
      const page = await openLogin(pos[1]);
      console.log('Sign in in the Chrome window, then close it. primetime keeps the session in its own profile.');
      const ctx = await browserContext();
      await new Promise((r) => { ctx.on('close', r); page.on('close', () => setTimeout(() => ctx.close().catch(() => {}), 500)); });
      return;
    }

    case 'apikey': {
      const auth = await import('../src/auth.js');
      const u = flags.email ? auth.getUserByEmail(flags.email) : auth.getUser(auth.listUsers().find((x) => x.role === 'owner')?.id);
      if (!u) throw new Error('No such user. Run primetime init first.');
      const k = auth.createApiKey(u, { name: flags.name || 'CLI', scope: flags.read ? 'read' : 'write' });
      console.log(`${k.key}   (${k.scope}, for ${u.email})\n\nClaude Code:\n  claude mcp add --transport http primetime ${config.publicUrl}/mcp --header "Authorization: Bearer ${k.key}"`);
      return;
    }

    case 'autostart': {
      const self = process.argv[1];
      if (process.platform === 'win32') {
        const win = await import('../src/windows.js');
        if (flags.off) {
          win.stopBackground();
          win.removeStartupShortcut();
          const hadTask = win.removeTask();
          console.log(`primetime no longer starts by itself${hadTask ? ' (start-with-Windows task removed)' : ''}. Data is untouched.`);
          return;
        }
        win.writeRunner({ cli: self, keepAwake: !flags['allow-sleep'] });
        if (flags['before-login']) win.installBeforeLogin();
        else { win.removeTask(); win.installStartupShortcut(); }
        console.log(flags['before-login']
          ? 'primetime now starts with Windows, even before you sign in (good for restarts after updates).'
          : 'primetime now starts in the background when you sign in to Windows.');
        console.log(`While it runs, Windows won't go to sleep on its own${flags['allow-sleep'] ? ' (off: --allow-sleep)' : ''}; closing a laptop lid still sleeps it.`);
        console.log(`Log: ${win.winPaths.log}   Stop: primetime stop   Remove: primetime autostart --off`);
        if (!flags['no-start']) {
          const r = await fetch(`http://127.0.0.1:${config.port}/healthz`).then((x) => x.ok).catch(() => false);
          if (!r) { win.startBackground(); console.log(`Starting now. Open ${config.localUrl} in a few seconds.`); }
        }
        return;
      } else if (process.platform === 'darwin') {
        console.log(`Save as ~/Library/LaunchAgents/com.primetime.plist, then: launchctl load ~/Library/LaunchAgents/com.primetime.plist
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.primetime</string><key>ProgramArguments</key><array><string>${process.execPath}</string><string>${self}</string><string>start</string><string>--no-open</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>`);
      } else {
        console.log(`Save as ~/.config/systemd/user/primetime.service, then: systemctl --user enable --now primetime
[Unit]
Description=primetime
[Service]
ExecStart=${process.execPath} ${self} start --no-open --no-browser
Restart=always
[Install]
WantedBy=default.target`);
      }
      return;
    }

    case 'stop': {
      if (process.platform !== 'win32') { console.log('Stop primetime where it runs: Ctrl+C in its terminal, systemctl --user stop primetime, or docker compose stop.'); return; }
      const win = await import('../src/windows.js');
      console.log(win.stopBackground() ? 'primetime stopped. It starts again at your next sign-in or restart (or now: primetime restart).' : 'No background primetime found.');
      return;
    }

    case 'restart': {
      if (process.platform !== 'win32') { console.log('Restart primetime where it runs (systemctl --user restart primetime, or docker compose restart).'); return; }
      const fs = await import('node:fs');
      const win = await import('../src/windows.js');
      if (!fs.existsSync(win.winPaths.runner)) throw new Error('Background running is not set up yet: primetime autostart');
      win.stopBackground();
      await new Promise((r) => setTimeout(r, 2000));
      win.startBackground();
      console.log(`Restarting. Open ${config.localUrl} in a few seconds.`);
      return;
    }

    case 'doctor': {
      const { hasFfmpeg, hasFfprobe } = await import('../src/media.js');
      const { listAccounts } = await import('../src/accounts.js');
      const { countUsers } = await import('../src/auth.js');
      const hasAdminPassword = () => countUsers() > 0;
      const { workerAlive } = await import('../src/worker.js');
      const ok = (b) => (b ? 'ok ' : '-- ');
      console.log(`${ok(true)}node ${process.versions.node}`);
      console.log(`${ok(hasAdminPassword())}accounts ${hasAdminPassword() ? `${countUsers()} user(s)` : 'none yet: run primetime init'}`);
      console.log(`${ok(await hasFfmpeg())}ffmpeg (converts PNG→JPEG for Instagram)`);
      console.log(`${ok(await hasFfprobe())}ffprobe (reads video length/size for checks)`);
      let pw = false; try { await import('playwright-core'); pw = true; } catch { try { await import('playwright'); pw = true; } catch { /* none */ } }
      console.log(`${ok(pw)}playwright-core (only for Chrome-driven accounts)`);
      console.log(`${ok(!/localhost/.test(config.publicUrl))}public URL ${config.publicUrl}${/localhost/.test(config.publicUrl) ? ' (Instagram/Threads images, TikTok and claude.ai need a public HTTPS URL; see docs/public-url.md)' : ''}`);
      console.log(`${ok(workerAlive())}worker ${workerAlive() ? 'running' : 'not running (primetime start)'}`);
      for (const a of listAccounts()) {
        const exp = a.token_expires_at ? Math.round((new Date(a.token_expires_at) - Date.now()) / 864e5) : null;
        console.log(`${ok(a.status === 'active' && (exp === null || exp > 3))}${a.platform}:${a.handle} ${a.status}${exp !== null ? `, token ${exp}d left` : ''}${a.last_error ? ` (${a.last_error})` : ''}`);
      }
      return;
    }

    case 'backup': {
      const { backupNow } = await import('../src/backup.js');
      const path = await import('node:path');
      const keep = Math.max(1, Number(flags.keep) || 14);
      const b = backupNow({ dir: typeof flags.dir === 'string' ? path.resolve(flags.dir) : undefined, keep, media: !!flags.media });
      if (process.env.PRIMETIME_SECRET) console.log('note: your key comes from PRIMETIME_SECRET, so keep that value somewhere safe too.');
      console.log(`backup written to ${b.path} (${b.mb} MB database${flags.media ? ' + media' : ''}); keeping the newest ${keep}${b.removed ? `, removed ${b.removed} older` : ''}`);
      console.log('To restore: stop primetime, then run: primetime restore --from <that folder>');
      return;
    }

    case 'pause': case 'resume': {
      const { setPaused } = await import('../src/service.js');
      setPaused(cmd === 'pause', { reason: pos.join(' ') });
      console.log(cmd === 'pause' ? 'Nothing goes out until you run: primetime resume' : 'Publishing is back on. Posts that are too late get a new slot.');
      return;
    }

    case 'report': {
      const fs = await import('node:fs');
      const { buildReport, reportHtml } = await import('../src/report.js');
      const { localDate } = await import('../src/time.js');
      const { getProject } = await import('../src/accounts.js');
      const r = buildReport({ project_id: typeof flags.brand === 'string' ? getProject(flags.brand)?.id : undefined, days: flags.days });
      const file = typeof flags.out === 'string' ? flags.out : `report-${localDate(new Date(r.to), r.timezone)}.html`;
      fs.writeFileSync(file, reportHtml(r));
      console.log(`${r.brand}: ${r.totals.posts} posts, ${r.totals.views} views in ${r.days} days. Written to ${file} (open it and print to PDF).`);
      return;
    }

    case 'restore': {
      // Put a backup back. primetime must be stopped; the current database is kept next to it first.
      const fs = await import('node:fs');
      const path = await import('node:path');
      const from = typeof flags.from === 'string' ? path.resolve(flags.from) : null;
      if (!from || !fs.existsSync(path.join(from, 'primetime.db'))) throw new Error('Give the backup folder: primetime restore --from <folder with primetime.db>');
      const db = await import('../src/db.js'); // loads node:sqlite quietly
      const { DatabaseSync } = await import('node:sqlite');
      const probe = new DatabaseSync(path.join(from, 'primetime.db'), { readOnly: true });
      const check = probe.prepare('PRAGMA integrity_check').get();
      const users = probe.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      probe.close();
      if (Object.values(check)[0] !== 'ok') throw new Error('That backup failed its integrity check; pick another one.');
      const { workerAlive } = await import('../src/worker.js');
      if (workerAlive() && !flags.force) throw new Error(`primetime is still running. Stop it first (${process.platform === 'win32' ? 'primetime stop' : 'docker compose stop primetime'}), then wait a minute.`);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      const safety = path.join(paths.home, `pre-restore-${stamp}.db`);
      db.getDb().exec(`VACUUM INTO '${safety.replace(/'/g, "''")}'`);
      db.closeDb();
      for (const ext of ['-wal', '-shm']) fs.rmSync(paths.db + ext, { force: true });
      fs.copyFileSync(path.join(from, 'primetime.db'), paths.db);
      if (fs.existsSync(path.join(from, 'secret.key'))) {
        if (fs.existsSync(paths.key) && fs.readFileSync(paths.key, 'utf8').trim() !== fs.readFileSync(path.join(from, 'secret.key'), 'utf8').trim()) {
          fs.copyFileSync(paths.key, path.join(paths.home, `secret.key.pre-restore-${stamp}`));
        }
        fs.copyFileSync(path.join(from, 'secret.key'), paths.key);
        try { fs.chmodSync(paths.key, 0o600); } catch { /* Windows */ }
      }
      if (flags.media && fs.existsSync(path.join(from, 'media'))) fs.cpSync(path.join(from, 'media'), paths.media, { recursive: true });
      console.log(`restored ${from} (${users} user${users === 1 ? '' : 's'}). The previous database is kept at ${safety}. Start primetime again.`);
      return;
    }

    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
