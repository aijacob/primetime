// The background loop: assigns slots, publishes what's due, collects metrics, refreshes tokens.
import { all, get, run, getSetting, setSetting, event } from './db.js';
import { config } from './config.js';
import { log, nowIso, parseJson, PlatformError } from './util.js';
import { getAccount, ensureFresh, markReauth, listAccounts } from './accounts.js';
import { driverFor } from './platforms/index.js';
import { getMediaMany } from './media.js';
import { lintPost } from './lint.js';
import { assignQueued, invalidateModels, runway } from './optimizer.js';
import { recordMetrics } from './analytics.js';
import { recycleEvergreen, onChange } from './service.js';
import { notify } from './notify.js';
import { pollFeeds } from './feeds.js';

const DEFAULT_CHECKPOINTS = [1, 24, 72, 168];
const BACKOFF_MIN = [5, 15, 45, 120];

/** Is some primetime worker (this process or another) alive? */
export function workerAlive(maxAgeMs = 90e3) {
  const hb = getSetting('worker_heartbeat', null);
  return !!hb && Date.now() - hb.at < maxAgeMs;
}

export class Worker {
  constructor({ browser = true } = {}) {
    this.browserEnabled = browser;
    this.running = false;
    this.timer = null;
    this.last = {};
    this.browserBusy = false;
  }

  start() {
    // Anything stuck in "publishing" from a crash may or may not have gone out: never auto-retry it.
    const stale = all("SELECT id FROM targets WHERE status = 'publishing' AND locked_at < ?", new Date(Date.now() - 20 * 60e3).toISOString());
    for (const s of stale) run("UPDATE targets SET status = 'needs_attention', last_error = 'Interrupted while publishing. Check the platform, then mark it published or retry.' WHERE id = ?", s.id);
    onChange(() => this.kick());
    this.timer = setInterval(() => this.tick(), config.tickSeconds * 1000);
    this.timer.unref?.();
    setTimeout(() => this.tick(), 500);
    log('info', `worker started (tick ${config.tickSeconds}s)`);
    return this;
  }

  stop() { clearInterval(this.timer); }

  kick() {
    clearTimeout(this.kickT);
    this.kickT = setTimeout(() => this.tick(), 300);
  }

  every(name, ms) {
    if (Date.now() - (this.last[name] || 0) < ms) return false;
    this.last[name] = Date.now();
    return true;
  }

  async tick() {
    if (this.running) { this.pending = true; return; }
    this.running = true;
    try {
      setSetting('worker_heartbeat', { pid: process.pid, at: Date.now(), browser: this.browserEnabled });
      if (this.every('assign', 5 * 60e3)) assignQueued();
      await this.publishDue();
      await this.collectMetrics();
      if (this.every('tokens', 60 * 60e3)) await this.refreshTokens();
      if (this.every('feeds', 30 * 60e3)) await pollFeeds().catch((e) => log('warn', `feeds: ${e.message}`));
      if (this.every('evergreen', 6 * 60 * 60e3)) recycleEvergreen();
      if (this.every('runway', 6 * 60 * 60e3)) await this.checkRunway();
    } catch (e) {
      log('error', 'worker tick failed:', e.stack || e.message);
    } finally {
      this.running = false;
      if (this.pending) { this.pending = false; this.kick(); }
    }
  }

  async publishDue() {
    const now = nowIso();
    const maxLateH = getSetting('max_late_hours', 6);
    const due = all(`SELECT t.* FROM targets t JOIN accounts a ON a.id = t.account_id
      WHERE t.status = 'scheduled' AND t.scheduled_at <= ? AND a.status = 'active' ORDER BY t.scheduled_at LIMIT 20`, now);
    const api = [], browser = [];
    for (const t of due) {
      const lateH = (Date.now() - new Date(t.scheduled_at)) / 36e5;
      if (lateH > maxLateH && t.slot_source !== 'now') {
        // Missed its window (computer asleep, account disconnected…). Don't post stale; re-slot or flag.
        if (t.slot_source === 'optimizer') { run("UPDATE targets SET status = 'queued', scheduled_at = NULL WHERE id = ?", t.id); assignQueued({ accountId: t.account_id }); }
        else run("UPDATE targets SET status = 'needs_attention', last_error = ? WHERE id = ?", `Missed its scheduled time by ${Math.round(lateH)}h; reschedule or retry.`, t.id);
        continue;
      }
      const claimed = run("UPDATE targets SET status = 'publishing', locked_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'", now, now, t.id).changes;
      if (!claimed) continue;
      (getAccount(t.account_id)?.driver === 'browser' ? browser : api).push(t);
    }
    // API posts in small parallel batches; browser posts strictly one at a time.
    for (let i = 0; i < api.length; i += 3) await Promise.all(api.slice(i, i + 3).map((t) => this.publishTarget(t)));
    if (browser.length && !this.browserBusy) {
      this.browserBusy = true;
      (async () => { for (const t of browser) await this.publishTarget(t); })().finally(() => { this.browserBusy = false; });
    } else for (const t of browser) run("UPDATE targets SET status = 'scheduled' WHERE id = ?", t.id);
  }

  async publishTarget(t) {
    const account = getAccount(t.account_id, true);
    const post = get('SELECT * FROM posts WHERE id = ?', t.post_id);
    const media = getMediaMany(parseJson(post.media_ids, []));
    const options = parseJson(t.options, {});
    const body = t.body_override ?? post.body;
    const label = `${account.platform}:${account.handle}`;
    const lint = lintPost({ platform: account.platform, body, media, options, format: post.format });
    if (lint.errors.length) return this.fail(t, account, `Blocked before publishing: ${lint.errors.join(' ')}`, 'failed');

    let driver;
    if (account.driver === 'browser') {
      if (!this.browserEnabled) return this.fail(t, account, 'This account posts through Chrome, but this worker runs without a browser (e.g. in Docker). Run primetime on your desktop or switch the account to API.', 'needs_attention');
      driver = (await import('./browser/driver.js')).browserDriver;
    } else driver = driverFor(account.platform);

    let acct = account;
    try { if (account.driver !== 'browser') acct = await ensureFresh(account); }
    catch (e) { return this.handleError(t, acct, e, label); }

    log('info', `publishing ${t.id} → ${label}`);
    try {
      const res = await driver.publish({ account: acct, creds: acct.creds, body, options, media, format: post.format, target: t, post });
      run(`UPDATE targets SET status = 'published', external_id = ?, external_url = ?, extra = ?, published_at = ?, locked_at = NULL, last_error = NULL, attempts = attempts + 1, updated_at = ? WHERE id = ?`,
        res.externalId ? String(res.externalId) : null, res.url || null, res.extra ? JSON.stringify(res.extra) : null, nowIso(), nowIso(), t.id);
      const cps = driverFor(account.platform).metricCheckpoints || DEFAULT_CHECKPOINTS;
      for (const h of cps) run('INSERT OR IGNORE INTO metric_jobs(target_id, checkpoint_hours, due_at) VALUES(?,?,?)', t.id, h, new Date(Date.now() + h * 36e5).toISOString());
      event('info', 'published', `${label} ${res.url || res.externalId || ''}`, { target_id: t.id, account_id: account.id });
      if (getSetting('notify_published', false)) notify('published', `Posted to ${label}: ${res.url || ''}`, { target_id: t.id });
      log('info', `published ${t.id} → ${res.url || res.externalId}`);
    } catch (e) {
      this.handleError(t, acct, e, label);
    }
  }

  handleError(t, account, e, label) {
    const msg = e.message || String(e);
    log('warn', `publish ${t.id} (${label}) failed: ${msg}`);
    if (!(e instanceof PlatformError)) e = new PlatformError(msg, { ambiguous: true });
    if (e.auth) {
      markReauth(account.id, `${label}: ${msg}`);
      notify('account.reauth', `${label} needs reconnecting: ${msg}`, { account_id: account.id });
      return this.fail(t, account, `Account needs reconnecting. ${msg}`, 'needs_attention', false);
    }
    if (e.ambiguous) return this.fail(t, account, `Might have gone through: ${msg}. Check ${label}, then "mark published" or retry.`, 'needs_attention');
    if (e.attention) return this.fail(t, account, msg, 'needs_attention');
    const attempts = (t.attempts || 0) + 1;
    if (e.retryable && attempts <= BACKOFF_MIN.length) {
      const waitMs = (e.retryAfter ? e.retryAfter * 1000 : BACKOFF_MIN[attempts - 1] * 60e3);
      run("UPDATE targets SET status = 'scheduled', scheduled_at = ?, attempts = ?, last_error = ?, locked_at = NULL WHERE id = ?", new Date(Date.now() + waitMs).toISOString(), attempts, msg, t.id);
      event('warn', 'retry', `${label}: ${msg} (retry ${attempts})`, { target_id: t.id });
      return;
    }
    return this.fail(t, account, msg, 'failed');
  }

  fail(t, account, msg, status, alert = true) {
    run('UPDATE targets SET status = ?, last_error = ?, locked_at = NULL, attempts = attempts + 1, updated_at = ? WHERE id = ?', status, msg, nowIso(), t.id);
    if (alert) notify(status === 'failed' ? 'publish.failed' : 'publish.attention', `${account.platform}:${account.handle}: ${msg}`, { target_id: t.id, account_id: account.id });
  }

  async collectMetrics() {
    const jobs = all(`SELECT j.*, t.account_id, t.external_id, t.published_at, t.extra FROM metric_jobs j JOIN targets t ON t.id = j.target_id
      WHERE j.done = 0 AND j.due_at <= ? ORDER BY j.due_at LIMIT 15`, nowIso());
    let got = 0;
    for (const j of jobs) {
      const done = () => run('UPDATE metric_jobs SET done = 1 WHERE target_id = ? AND checkpoint_hours = ?', j.target_id, j.checkpoint_hours);
      const account = getAccount(j.account_id, true);
      if (!account || !j.external_id) { done(); continue; }
      const driver = driverFor(account.platform);
      if (!driver.metrics || !account.creds || !Object.keys(account.creds).length || account.status !== 'active') { done(); continue; }
      try {
        const acct = await ensureFresh(account);
        const target = { id: j.target_id, external_id: j.external_id, published_at: j.published_at, extra: parseJson(j.extra, null) };
        const m = await driver.metrics({ account: acct, creds: acct.creds, target, updateTarget: (p) => run('UPDATE targets SET external_id = COALESCE(?, external_id), external_url = COALESCE(?, external_url) WHERE id = ?', p.external_id, p.external_url, j.target_id) });
        if (m) { recordMetrics(j.target_id, m, 'api'); got++; }
        done();
      } catch (e) {
        const ageH = (Date.now() - new Date(j.published_at)) / 36e5;
        if (e.auth || ageH > j.checkpoint_hours + 48 || e.status === 403 || e.status === 400) { done(); event('warn', 'metrics', `${account.platform}: ${e.message}`, { target_id: j.target_id }); }
        else run('UPDATE metric_jobs SET due_at = ? WHERE target_id = ? AND checkpoint_hours = ?', new Date(Date.now() + 2 * 36e5).toISOString(), j.target_id, j.checkpoint_hours);
      }
    }
    if (got) invalidateModels();
  }

  async refreshTokens() {
    for (const a of listAccounts({ includePaused: false })) {
      if (!a.token_expires_at) continue;
      const left = new Date(a.token_expires_at) - Date.now();
      if (left > 7 * 864e5) continue;
      try {
        const full = getAccount(a.id, true);
        const fresh = await ensureFresh(full, 3 * 864e5);
        if (new Date(fresh.token_expires_at) - Date.now() < 5 * 864e5) {
          const key = `warned_${a.id}`;
          if (Date.now() - (getSetting(key, 0)) > 864e5) {
            setSetting(key, Date.now());
            notify('token.expiring', `${a.platform}:${a.handle} access expires ${fresh.token_expires_at.slice(0, 10)}. Reconnect it in the dashboard.`, { account_id: a.id });
          }
        }
      } catch (e) { log('warn', `token refresh ${a.platform}:${a.handle}: ${e.message}`); }
    }
  }

  async checkRunway() {
    const lowDays = getSetting('queue_low_days', 3);
    for (const r of runway()) {
      if (r.days_covered >= lowDays) continue;
      const key = `runway_${r.account_id}`;
      if (Date.now() - getSetting(key, 0) < 864e5) continue;
      setSetting(key, Date.now());
      notify('queue.low', `${r.platform}:${r.handle} has ${r.days_covered} days of posts left. Time to batch more.`, { account_id: r.account_id });
    }
  }
}
