import { all, get, run, event } from './db.js';
import { encrypt, decrypt } from './crypto.js';
import { id, nowIso, parseJson, log } from './util.js';
import { config } from './config.js';
import { DEFAULT_CADENCE, DEFAULT_GAP } from './platforms/specs.js';
import { driverFor } from './platforms/index.js';
import { isValidTz, readActiveHours } from './time.js';

export function ensureDefaultProject() {
  let p = get('SELECT * FROM projects ORDER BY created_at LIMIT 1');
  if (!p) {
    const pid = id('p_');
    run('INSERT INTO projects(id, name, timezone, require_approval, created_at) VALUES(?,?,?,?,?)', pid, 'Main', config.defaultTz, 0, nowIso());
    p = get('SELECT * FROM projects WHERE id = ?', pid);
  }
  return p;
}

const shapeProject = (p) => p && ({ ...p, quiet_dates: parseJson(p.quiet_dates, []), autopilot: parseJson(p.autopilot, null) });
export function listProjects() { return all('SELECT * FROM projects ORDER BY created_at').map(shapeProject); }
export function getProject(pid) { return shapeProject(get('SELECT * FROM projects WHERE id = ? OR name = ? COLLATE NOCASE', pid, pid)) || null; }

/** Dates when nothing goes out: [{ from: "2027-02-10", to: "2027-02-12", reason }] in the brand's time zone. */
export function cleanQuietDates(list) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  return [].concat(list || []).map((q) => {
    const from = String(q.from || '').trim(), to = String(q.to || q.from || '').trim();
    if (!day.test(from) || !day.test(to) || isNaN(new Date(from)) || isNaN(new Date(to))) throw new Error('Quiet dates look like 2026-12-31.');
    if (to < from) throw new Error(`Quiet dates end before they start: ${from} to ${to}.`);
    return { from, to, reason: String(q.reason || '').slice(0, 80) };
  }).sort((a, b) => a.from.localeCompare(b.from)).slice(0, 60);
}
export const quietOn = (list, date) => (list || []).find((q) => date >= q.from && date <= q.to) || null;

/** Remove an empty brand. Move or remove its accounts first. */
export function deleteProject(pid) {
  if (get('SELECT COUNT(*) n FROM projects').n < 2) throw new Error('Keep at least one brand.');
  if (get('SELECT COUNT(*) n FROM accounts WHERE project_id = ?', pid).n) throw new Error('This brand still has accounts. Move them to another brand or remove them first.');
  run('DELETE FROM feeds WHERE project_id = ?', pid);
  run('DELETE FROM projects WHERE id = ?', pid);
}

export function createProject({ name, timezone, require_approval = false, voice, notes }) {
  if (timezone && !isValidTz(timezone)) throw new Error(`Unknown time zone: ${timezone}`);
  if (!String(name || '').trim()) throw new Error('Give the brand a name.');
  if (getProject(name)) throw new Error(`There is already a brand called ${name}.`);
  const pid = id('p_');
  run('INSERT INTO projects(id, name, timezone, require_approval, voice, notes, created_at) VALUES(?,?,?,?,?,?,?)', pid, name, timezone || config.defaultTz, require_approval ? 1 : 0, voice, notes, nowIso());
  return getProject(pid);
}

export function updateProject(pid, patch) {
  const p = getProject(pid);
  if (!p) throw new Error('Brand not found');
  if (patch.timezone && !isValidTz(patch.timezone)) throw new Error(`Unknown time zone: ${patch.timezone}`);
  const next = { ...p, ...patch };
  if (!String(next.name || '').trim()) throw new Error('Give the brand a name.');
  run('UPDATE projects SET name=?, timezone=?, require_approval=?, voice=?, notes=?, quiet_dates=?, utm_domains=? WHERE id=?', String(next.name).trim().slice(0, 80), next.timezone, next.require_approval ? 1 : 0, next.voice, next.notes, JSON.stringify(cleanQuietDates(next.quiet_dates)), next.utm_domains ? String(next.utm_domains).slice(0, 500) : null, p.id);
  return getProject(p.id);
}

function hydrate(a, withCreds = false) {
  if (!a) return null;
  const out = { ...a, meta: parseJson(a.meta, {}) };
  if (withCreds) out.creds = a.credentials ? decrypt(a.credentials) : {};
  delete out.credentials;
  out.tz = a.audience_tz || get('SELECT timezone FROM projects WHERE id = ?', a.project_id)?.timezone || config.defaultTz;
  return out;
}

export function listAccounts({ project_id, platform, includePaused = true } = {}) {
  return all('SELECT * FROM accounts ORDER BY platform, handle')
    .filter((a) => (!project_id || a.project_id === project_id) && (!platform || a.platform === platform) && (includePaused || a.status === 'active'))
    .map((a) => hydrate(a));
}

export function getAccount(aid, withCreds = false) {
  return hydrate(get('SELECT * FROM accounts WHERE id = ?', aid), withCreds);
}

/** Resolve "x", "instagram:oldport", "@handle", or an account id to account rows. */
export function resolveAccounts(refs, project_id) {
  const accts = listAccounts({ includePaused: true });
  const out = new Map();
  for (const raw of [].concat(refs || [])) {
    const r = String(raw).trim();
    if (!r) continue;
    if (r === 'all') { accts.filter((a) => (!project_id || a.project_id === project_id) && a.status !== 'paused').forEach((a) => out.set(a.id, a)); continue; }
    const byId = accts.find((a) => a.id === r);
    if (byId) { out.set(byId.id, byId); continue; }
    const [plat, handle] = r.toLowerCase().split(':');
    const matches = accts.filter((a) => a.platform === plat && (!project_id || a.project_id === project_id) && (!handle || [a.handle, a.display_name, a.external_id].some((v) => String(v || '').toLowerCase().replace(/^@|^u\//, '') === handle.replace(/^@/, ''))));
    if (!matches.length) {
      const byHandle = accts.filter((a) => String(a.handle || '').toLowerCase() === r.toLowerCase().replace(/^@/, ''));
      if (!byHandle.length) throw new Error(`No connected account matches "${r}". Connected: ${accts.map((a) => `${a.platform}:${a.handle}`).join(', ') || 'none'}`);
      byHandle.forEach((a) => out.set(a.id, a));
    } else matches.forEach((a) => out.set(a.id, a));
  }
  return [...out.values()];
}

export function upsertAccount(project_id, a) {
  const existing = get('SELECT id FROM accounts WHERE platform = ? AND external_id = ?', a.platform, a.external_id);
  if (existing) {
    run(`UPDATE accounts SET handle=?, display_name=?, credentials=?, token_expires_at=?, meta=?, status='active', last_error=NULL WHERE id=?`,
      a.handle, a.display_name, encrypt(a.credentials), a.token_expires_at, JSON.stringify(a.meta || {}), existing.id);
    event('info', 'account.reconnected', `${a.platform}:${a.handle} reconnected`, { account_id: existing.id });
    return getAccount(existing.id);
  }
  const aid = id('a_');
  run(`INSERT INTO accounts(id, project_id, platform, handle, display_name, external_id, driver, credentials, token_expires_at,
       cadence_per_day, min_gap_minutes, meta, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  aid, project_id, a.platform, a.handle, a.display_name, a.external_id, a.driver || 'api', encrypt(a.credentials), a.token_expires_at,
  DEFAULT_CADENCE[a.platform] ?? 1, DEFAULT_GAP[a.platform] ?? 180, JSON.stringify(a.meta || {}), nowIso());
  event('info', 'account.connected', `${a.platform}:${a.handle} connected`, { account_id: aid });
  return getAccount(aid);
}

const EDITABLE = ['project_id', 'audience_tz', 'cadence_per_day', 'min_gap_minutes', 'active_hours', 'status', 'driver', 'handle'];
export function updateAccount(aid, patch) {
  const a = get('SELECT * FROM accounts WHERE id = ?', aid);
  if (!a) throw new Error('Account not found');
  if (patch.audience_tz && !isValidTz(patch.audience_tz)) throw new Error(`Unknown time zone: ${patch.audience_tz}`);
  if ('active_hours' in patch && !readActiveHours(patch.active_hours)) throw new Error('Active hours look like "8-23", or "20-2" to run past midnight.');
  const number = (k, lo, hi, what) => { if (!(k in patch)) return; const v = Number(patch[k]); if (patch[k] === '' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(what); patch = { ...patch, [k]: v }; };
  number('cadence_per_day', 0.03, 48, 'Posts a day must be between 0.03 (about one a month) and 48.');
  number('min_gap_minutes', 0, 43200, 'The minimum gap must be between 0 and 30 days.');
  if ('status' in patch && !['active', 'paused'].includes(patch.status)) throw new Error('status is "active" or "paused"');
  if ('project_id' in patch && !get('SELECT id FROM projects WHERE id = ?', patch.project_id)) throw new Error('Unknown brand.');
  if (patch.driver && !['api', 'browser'].includes(patch.driver)) throw new Error('driver is "api" or "browser"');
  for (const k of EDITABLE) if (k in patch) run(`UPDATE accounts SET ${k} = ? WHERE id = ?`, patch[k] === '' ? null : patch[k], aid);
  if (patch.meta) run('UPDATE accounts SET meta = ? WHERE id = ?', JSON.stringify({ ...parseJson(a.meta, {}), ...patch.meta }), aid);
  return getAccount(aid);
}

export function deleteAccount(aid) {
  run("UPDATE targets SET status = 'cancelled', last_error = 'account removed' WHERE account_id = ? AND status IN ('queued','scheduled','pending_approval')", aid);
  run('DELETE FROM accounts WHERE id = ?', aid);
}

export function saveCreds(aid, credentials, token_expires_at) {
  run('UPDATE accounts SET credentials = ?, token_expires_at = COALESCE(?, token_expires_at) WHERE id = ?', encrypt(credentials), token_expires_at, aid);
}

export function markReauth(aid, message) {
  run("UPDATE accounts SET status = 'reauth', last_error = ? WHERE id = ?", message, aid);
  event('error', 'account.reauth', message, { account_id: aid });
}

const refreshing = new Map();
/** Refresh the token if it expires within `withinMs`. Returns the account with fresh creds. */
export function ensureFresh(account, withinMs = 10 * 60e3) {
  // Refresh tokens are often single-use, so posts going out together must share one refresh.
  if (!refreshing.has(account.id)) refreshing.set(account.id, refreshNow(account, withinMs).finally(() => refreshing.delete(account.id)));
  return refreshing.get(account.id);
}
async function refreshNow(account, withinMs) {
  const driver = driverFor(account.platform);
  if (!driver.refresh || !account.token_expires_at) return account;
  account = getAccount(account.id, true) || account; // someone may have refreshed it since the caller read it
  if (new Date(account.token_expires_at).getTime() - Date.now() > withinMs) return account;
  try {
    const r = await driver.refresh(account.creds, account);
    if (!r) return account;
    saveCreds(account.id, r.credentials, r.token_expires_at);
    log('info', `refreshed token for ${account.platform}:${account.handle}`);
    return getAccount(account.id, true);
  } catch (e) {
    // Only a clear "no" from the platform means the sign-in is dead. A dropped connection is just a retry.
    const refused = e.auth || (e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 408);
    if (refused && new Date(account.token_expires_at).getTime() < Date.now()) { markReauth(account.id, `Token expired and refresh failed: ${e.message}`); e.auth = true; }
    throw e;
  }
}

/** An account that posts through your logged-in Chrome instead of an API (no developer app needed). */
export function addBrowserAccount({ project_id, platform, handle, mode = 'assist' }) {
  if (!handle) throw new Error('Give the account handle (e.g. "oldport").');
  const a = upsertAccount(project_id || ensureDefaultProject().id, {
    platform, external_id: `chrome:${handle.toLowerCase().replace(/^@/, '')}`, handle: handle.replace(/^@/, ''), display_name: handle,
    credentials: {}, meta: { browser_mode: mode === 'auto' ? 'auto' : 'assist' }, driver: 'browser',
  });
  run("UPDATE accounts SET driver = 'browser' WHERE id = ?", a.id);
  return getAccount(a.id);
}
