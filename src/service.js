// The one place that creates and changes posts. Dashboard API, MCP tools and CLI all call this.
import { all, get, run, tx, event, setSetting } from './db.js';
import { id, nowIso, parseJson, csvParse } from './util.js';
import { ensureDefaultProject, getProject, resolveAccounts, getAccount, quietOn } from './accounts.js';
import { resolveMediaRefs, getMediaMany } from './media.js';
import { lintPost } from './lint.js';
import { assignQueued, pickBestSlot, invalidateModels } from './optimizer.js';
import { parseWhen, localDate } from './time.js';
import { getSetting } from './db.js';
import { atLeast } from './roles.js';

const ACTIVE = ['pending_approval', 'queued', 'scheduled'];
export const REAUTH_NOTE = 'Account needs reconnecting.';

// ---------- who may do what ----------
// actor is the signed-in user; no actor means the person at the computer (CLI, stdio) or primetime itself.
const gated = (actor) => !!actor && !atLeast(actor, 'admin') && getSetting('editor_requires_approval', true);
const deny = (msg) => { throw Object.assign(new Error(msg), { status: 403 }); };
const mustWrite = (actor) => { if (actor && !atLeast(actor, 'editor')) deny('Viewers can\'t change posts.'); };
const mustAdmin = (actor, what) => { if (actor && !atLeast(actor, 'admin')) deny(`Only admins can ${what}.`); };
let kick = () => {};
export function onChange(fn) { kick = fn; }

function overrideFor(map, account) {
  if (!map) return undefined;
  return map[account.id] ?? map[`${account.platform}:${account.handle}`] ?? map[account.platform];
}

function optionsFor(common, perPlatform, account) {
  return { ...(common || {}), ...(perPlatform?.[account.platform] || {}), ...(perPlatform?.[account.id] || {}) };
}

/** Decide the time fields for a target. Returns { status, scheduled_at, slot_source }. */
function timing(when, account, { window_hours, not_before, tz }) {
  const w = when == null || when === '' ? 'queue' : String(when).toLowerCase();
  if (w === 'queue' || w === 'auto') return { status: 'queued', scheduled_at: null, slot_source: 'optimizer' };
  if (w === 'now') return { status: 'scheduled', scheduled_at: nowIso(), slot_source: 'now' };
  if (w === 'best') {
    const from = not_before ? new Date(not_before) : new Date();
    return { status: 'scheduled', scheduled_at: pickBestSlot(account, { from, withinHours: window_hours || 72 }).toISOString(), slot_source: 'optimizer' };
  }
  const at = parseWhen(when, tz);
  if (!at) throw new Error(`Could not understand the time "${when}". Use "best", "queue", "now", "2026-12-24 19:30" or an ISO time.`);
  if (at.getTime() < Date.now() - 5 * 60e3) throw new Error(`${at.toISOString()} is in the past.`);
  const quiet = quietOn(getProject(account.project_id)?.quiet_dates, localDate(at, tz));
  if (quiet) throw new Error(`${localDate(at, tz)} is a quiet day${quiet.reason ? ` (${quiet.reason})` : ''}. Pick another date, or change quiet days in Settings.`);
  return { status: 'scheduled', scheduled_at: at.toISOString(), slot_source: 'manual' };
}

export async function createPost(input) {
  let project = input.project ? getProject(input.project) : null;
  if (input.project && !project) throw new Error(`Unknown brand "${input.project}"`);
  const body = String(input.text ?? input.body ?? '');
  const refs = input.accounts?.length ? input.accounts : input.platforms;
  if (!refs || (Array.isArray(refs) && !refs.length)) throw new Error('Say where to post: accounts (ids or "platform:handle") or platforms (e.g. ["x","linkedin"]).');
  const accounts = resolveAccounts(refs, project?.id);
  if (!accounts.length) throw new Error('No matching connected accounts.');
  // No brand given: use the one these accounts belong to, so its time zone and approval rule apply.
  project ??= getProject(accounts[0].project_id) || ensureDefaultProject();
  const actor = input.actor;
  mustWrite(actor);
  const media = await resolveMediaRefs(input.media || input.media_ids || [], { local: !actor || atLeast(actor, 'admin') });
  for (const [i, alt] of (input.alt_texts || []).entries()) if (media[i] && alt) run('UPDATE media SET alt = ? WHERE id = ?', alt, media[i].id);

  // Lint every target first; refuse the whole post if any target has hard errors.
  const plans = accounts.map((a) => {
    const text = overrideFor(input.overrides, a) ?? body;
    const options = optionsFor(input.options, input.platform_options, a);
    const lint = lintPost({ platform: a.platform, body: text, media: getMediaMany(media.map((m) => m.id)), options, format: input.format || 'auto', accountId: a.id });
    return { a, text, options, lint };
  });
  const blocking = plans.filter((p) => p.lint.errors.length);
  if (blocking.length && !input.force) {
    const msg = blocking.map((p) => `${p.a.platform}:${p.a.handle}: ${p.lint.errors.join(' ')}`).join('\n');
    const err = new Error(`Fix these before scheduling:\n${msg}`);
    err.lint = Object.fromEntries(plans.map((p) => [p.a.id, p.lint]));
    throw err;
  }

  // Editors' posts wait for an admin unless the owner turned that off; viewers can't post at all.
  const skipApproval = input.approval === 'auto' && (!actor || atLeast(actor, 'admin'));
  const needsApproval = gated(actor) || input.approval === 'required' || (!!project.require_approval && !skipApproval);
  const variants = [].concat(input.variants || []).map((v) => String(v).trim()).filter(Boolean).slice(0, 20);
  for (const v of variants) for (const p of plans) {
    const l = lintPost({ platform: p.a.platform, body: v, media, options: p.options, format: input.format || 'auto', accountId: p.a.id });
    if (l.errors.length) throw new Error(`Alternate version "${v.slice(0, 40)}…" doesn't fit ${p.a.platform}: ${l.errors.join(' ')}`);
  }
  const pid = id('post_');
  const now = nowIso();
  const notBefore = input.not_before ? parseWhen(input.not_before, project.timezone)?.toISOString() : null;
  tx(() => {
    run(`INSERT INTO posts(id, project_id, body, media_ids, format, campaign, source, priority, evergreen, recycle_after_days, notes, created_at, updated_at, created_by, pillar, variants)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, pid, project.id, body, JSON.stringify(media.map((m) => m.id)), input.format || 'auto', input.campaign || null,
    input.source || 'api', input.priority || 0, input.evergreen ? 1 : 0, input.recycle_after_days || null, input.notes || null, now, now, actor?.id || null, input.pillar || null, variants.length ? JSON.stringify(variants) : null);
    for (const p of plans) {
      const opts = { ...p.options };
      let t;
      if (needsApproval) {
        opts._when = input.when ?? 'queue';
        opts._window_hours = input.window_hours;
        t = { status: 'pending_approval', scheduled_at: null, slot_source: null };
        const at = input.when && !['best', 'queue', 'auto', 'now'].includes(String(input.when).toLowerCase()) ? parseWhen(input.when, project.timezone) : null;
        if (at) t.scheduled_at = at.toISOString();
      } else {
        t = timing(input.when, p.a, { window_hours: input.window_hours, not_before: notBefore, tz: project.timezone });
      }
      run(`INSERT INTO targets(id, post_id, account_id, body_override, options, status, scheduled_at, slot_source, not_before, created_at, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`, id('t_'), pid, p.a.id, p.text === body ? null : p.text, JSON.stringify(opts), t.status, t.scheduled_at, t.slot_source, notBefore, now, now);
    }
  });
  if (!needsApproval) for (const p of plans) assignQueued({ accountId: p.a.id });
  if (needsApproval) event('info', 'approval.needed', `Post ${pid} waits for approval`, { data: { post_id: pid } });
  kick();
  const out = getPost(pid);
  out.lint = Object.fromEntries(plans.map((p) => [`${p.a.platform}:${p.a.handle}`, { warnings: p.lint.warnings, tips: p.lint.tips }]));
  return out;
}

export function getPost(pid) {
  const p = get('SELECT * FROM posts WHERE id = ?', pid);
  if (!p) return null;
  const targets = all(`SELECT t.*, a.platform, a.handle, a.driver FROM targets t JOIN accounts a ON a.id = t.account_id WHERE t.post_id = ? ORDER BY a.platform`, pid)
    .map(shapeTarget);
  return { ...p, variants: parseJson(p.variants, []), media_ids: parseJson(p.media_ids, []), media: getMediaMany(parseJson(p.media_ids, [])).map(({ path, public_token, ...m }) => m), targets };
}

function shapeTarget(t) {
  const { locked_at, ...rest } = t;
  return { ...rest, options: parseJson(t.options, {}), extra: parseJson(t.extra, null) };
}

/** Calendar/list view: one row per target. */
export function listTargets({ id: tid, status, from, to, account_id, project_id, campaign, q, limit = 500 } = {}) {
  const where = [], args = [];
  const iso = (v) => { const d = new Date(v); if (isNaN(d)) throw new Error(`"${v}" is not a date.`); return d.toISOString(); };
  if (tid) { where.push('t.id = ?'); args.push(tid); }
  if (q) { where.push('(COALESCE(t.body_override, p.body) LIKE ? OR p.campaign LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  if (status) { const s = [].concat(status); where.push(`t.status IN (${s.map(() => '?').join(',')})`); args.push(...s); }
  if (from) { where.push('COALESCE(t.published_at, t.scheduled_at) >= ?'); args.push(iso(from)); }
  if (to) { where.push('COALESCE(t.published_at, t.scheduled_at) <= ?'); args.push(iso(to)); }
  if (account_id) { where.push('t.account_id = ?'); args.push(account_id); }
  if (project_id) { where.push('a.project_id = ?'); args.push(project_id); }
  if (campaign) { where.push('p.campaign = ?'); args.push(campaign); }
  const rows = all(`SELECT t.*, a.platform, a.handle, a.driver, p.body, p.media_ids, p.campaign, p.format, p.project_id, p.created_by, p.pillar, p.evergreen,
      (SELECT name FROM users u WHERE u.id = p.created_by) AS author,
      (SELECT json_object('views', COALESCE(m.views, m.reach), 'likes', m.likes, 'comments', m.comments, 'shares', m.shares, 'saves', m.saves)
         FROM metrics m WHERE m.target_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_metrics
    FROM targets t JOIN accounts a ON a.id = t.account_id JOIN posts p ON p.id = t.post_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY COALESCE(t.published_at, t.scheduled_at, '9999') ASC LIMIT ?`, ...args, limit);
  return rows.map((r) => ({ ...shapeTarget(r), media_ids: parseJson(r.media_ids, []), text: r.body_override ?? r.body, last_metrics: parseJson(r.last_metrics, null) }));
}

function targetsOf(ref) {
  const t = get('SELECT * FROM targets WHERE id = ?', ref);
  if (t) return [t];
  const ts = all('SELECT * FROM targets WHERE post_id = ?', ref);
  if (!ts.length) throw new Error(`No post or target with id ${ref}`);
  return ts;
}

export async function updatePost(pid, patch, { actor } = {}) {
  mustWrite(actor);
  const p = get('SELECT * FROM posts WHERE id = ?', pid);
  if (!p) throw new Error('Post not found');
  const targets = all('SELECT * FROM targets WHERE post_id = ?', pid);
  const editable = targets.filter((t) => ACTIVE.includes(t.status) || t.status === 'failed' || t.status === 'needs_attention');
  if (!editable.length) throw new Error('Nothing left to edit: every target is published or cancelled.');
  const now = nowIso();
  const changesContent = ['text', 'media', 'options', 'overrides'].some((k) => patch[k] !== undefined);
  if (changesContent) {
    const media = patch.media !== undefined ? await resolveMediaRefs(patch.media, { local: !actor || atLeast(actor, 'admin') }) : getMediaMany(parseJson(p.media_ids, []));
    const body = patch.text !== undefined ? String(patch.text) : p.body;
    for (const t of editable) {
      const a = getAccount(t.account_id);
      if (!a) continue;
      const text = overrideFor(patch.overrides, a) ?? (t.body_override && patch.text === undefined ? t.body_override : body);
      const l = lintPost({ platform: a.platform, body: text, media, options: { ...parseJson(t.options, {}), ...(patch.options || {}) }, format: p.format, accountId: a.id });
      if (l.errors.length && !patch.force) throw new Error(`${a.platform}:${a.handle}: ${l.errors.join(' ')}`);
    }
    run('UPDATE posts SET body = ?, media_ids = ?, updated_at = ? WHERE id = ?', body, JSON.stringify(media.map((m) => m.id)), now, pid);
    for (const t of editable) {
      const a = getAccount(t.account_id);
      if (!a) continue;
      const o = overrideFor(patch.overrides, a);
      if (o !== undefined) run('UPDATE targets SET body_override = ?, updated_at = ? WHERE id = ?', o === body ? null : o, now, t.id);
      else if (patch.text !== undefined) run('UPDATE targets SET body_override = NULL, updated_at = ? WHERE id = ?', now, t.id);
    }
  }
  if (patch.options) for (const t of editable) run('UPDATE targets SET options = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...parseJson(t.options, {}), ...patch.options }), now, t.id);
  if (patch.campaign !== undefined) run('UPDATE posts SET campaign = ? WHERE id = ?', patch.campaign, pid);
  const everyCopy = ['text', 'media', 'options'].some((k) => patch[k] !== undefined);
  if (changesContent && gated(actor)) for (const t of editable) if (everyCopy || overrideFor(patch.overrides, getAccount(t.account_id)) !== undefined) holdForApproval(t);
  if (patch.when !== undefined) for (const t of editable) reschedule(t.id, patch.when, { window_hours: patch.window_hours, actor });
  kick();
  return getPost(pid);
}

/** What an editor changed has to be approved again. Keeps the time it had. */
function holdForApproval(t) {
  if (t.status === 'pending_approval') return;
  const opts = { ...parseJson(t.options, {}), ...parseJson(get('SELECT options FROM targets WHERE id = ?', t.id)?.options, {}) };
  const own = t.slot_source === 'manual' && t.scheduled_at;
  opts._when = 'queue';
  run("UPDATE targets SET status = 'pending_approval', scheduled_at = ?, slot_source = NULL, options = ?, last_error = NULL, updated_at = ? WHERE id = ?", own ? t.scheduled_at : null, JSON.stringify(opts), nowIso(), t.id);
}

export function reschedule(targetId, when, { window_hours, actor } = {}) {
  mustWrite(actor);
  const t = get('SELECT * FROM targets WHERE id = ?', targetId);
  if (!t) throw new Error('Target not found');
  if (['published', 'publishing'].includes(t.status)) throw new Error('Already published.');
  const a = getAccount(t.account_id);
  const tz = get('SELECT timezone FROM projects p JOIN posts x ON x.project_id = p.id WHERE x.id = ?', t.post_id)?.timezone || a.tz;
  if (!a) throw new Error('That account was removed.');
  const waiting = t.status === 'pending_approval';
  const again = gated(actor) && ['cancelled', 'failed', 'needs_attention'].includes(t.status);
  if (waiting || again) {
    // Moving a post that waits for approval changes when it will go out, not whether it may.
    const tm = timing(when, a, { window_hours, not_before: t.not_before, tz });
    const opts = { ...parseJson(t.options, {}), _when: tm.slot_source === 'manual' ? 'queue' : String(when || 'queue'), _window_hours: window_hours };
    run("UPDATE targets SET status = 'pending_approval', scheduled_at = ?, options = ?, last_error = NULL, updated_at = ? WHERE id = ?", tm.slot_source === 'manual' ? tm.scheduled_at : null, JSON.stringify(opts), nowIso(), targetId);
    return shapeTarget(get('SELECT * FROM targets WHERE id = ?', targetId));
  }
  const before = { status: t.status, scheduled_at: t.scheduled_at };
  run("UPDATE targets SET status = 'queued', scheduled_at = NULL WHERE id = ?", targetId);
  let tm;
  try { tm = timing(when, a, { window_hours, not_before: t.not_before, tz }); }
  catch (e) { run('UPDATE targets SET status = ?, scheduled_at = ? WHERE id = ?', before.status, before.scheduled_at, targetId); throw e; }
  run('UPDATE targets SET status = ?, scheduled_at = ?, slot_source = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?', tm.status, tm.scheduled_at, tm.slot_source, nowIso(), targetId);
  if (tm.status === 'queued') assignQueued({ accountId: a.id });
  kick();
  return shapeTarget(get('SELECT * FROM targets WHERE id = ?', targetId));
}

export function cancel(ref, { actor } = {}) {
  mustWrite(actor);
  const n = targetsOf(ref).filter((t) => ACTIVE.includes(t.status) || ['failed', 'needs_attention'].includes(t.status))
    .map((t) => run("UPDATE targets SET status = 'cancelled', updated_at = ? WHERE id = ?", nowIso(), t.id)).length;
  kick();
  return { cancelled: n };
}

export function listCampaigns({ project_id } = {}) {
  return all(`SELECT p.campaign, COUNT(DISTINCT p.id) posts, SUM(t.status = 'published') published, SUM(t.status IN ('queued','scheduled','pending_approval')) upcoming,
      MIN(COALESCE(t.published_at, t.scheduled_at)) first_at, MAX(COALESCE(t.published_at, t.scheduled_at)) last_at
    FROM posts p JOIN targets t ON t.post_id = p.id WHERE p.campaign IS NOT NULL AND p.campaign != '' AND (? IS NULL OR p.project_id = ?) GROUP BY p.campaign ORDER BY last_at DESC`, project_id || null, project_id || null);
}

export function approve(refs, { actor } = {}) {
  mustAdmin(actor, 'approve posts');
  let n = 0;
  for (const ref of [].concat(refs)) {
    for (const t of targetsOf(ref).filter((x) => x.status === 'pending_approval')) {
      const opts = parseJson(t.options, {});
      const when = t.scheduled_at || opts._when || 'queue';
      const wh = opts._window_hours;
      delete opts._when; delete opts._window_hours;
      run("UPDATE targets SET options = ?, status = 'queued' WHERE id = ?", JSON.stringify(opts), t.id);
      if (t.scheduled_at && new Date(t.scheduled_at) < new Date()) reschedule(t.id, 'best', { window_hours: wh });
      else reschedule(t.id, when, { window_hours: wh });
      n++;
    }
  }
  return { approved: n };
}

export function retry(ref, { actor } = {}) {
  mustWrite(actor);
  let n = 0;
  for (const t of targetsOf(ref).filter((x) => ['failed', 'needs_attention'].includes(x.status))) {
    run("UPDATE targets SET status = 'scheduled', scheduled_at = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?", nowIso(), nowIso(), t.id);
    n++;
  }
  kick();
  return { retried: n };
}

export function publishNow(ref, { actor } = {}) {
  mustWrite(actor);
  const targets = targetsOf(ref);
  if (targets.some((t) => t.status === 'pending_approval')) mustAdmin(actor, 'publish a post that waits for approval');
  let n = 0;
  for (const t of targets.filter((x) => ['queued', 'scheduled', 'pending_approval', 'failed'].includes(x.status))) {
    run("UPDATE targets SET status = 'scheduled', scheduled_at = ?, slot_source = 'now', attempts = 0, updated_at = ? WHERE id = ?", nowIso(), nowIso(), t.id);
    n++;
  }
  kick();
  return { publishing: n };
}

/** For "needs attention" posts that actually went live (or were posted by hand). */
export function markPublished(targetId, { url, external_id, actor } = {}) {
  mustWrite(actor);
  const cur = get('SELECT status FROM targets WHERE id = ?', targetId);
  if (!cur) throw new Error('Target not found');
  if (cur.status === 'pending_approval') mustAdmin(actor, 'do that to a post that waits for approval');
  if (url && !/^https?:\/\//.test(url)) throw new Error('The post link must start with http:// or https://.');
  run("UPDATE targets SET status = 'published', external_url = COALESCE(?, external_url), external_id = COALESCE(?, external_id), published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?",
    url, external_id, nowIso(), nowIso(), targetId);
  invalidateModels();
  return shapeTarget(get('SELECT * FROM targets WHERE id = ?', targetId));
}

export function deletePost(pid, { actor } = {}) {
  mustWrite(actor);
  const live = get("SELECT COUNT(*) n FROM targets WHERE post_id = ? AND status IN ('published','publishing')", pid).n;
  if (live) throw new Error('This post is already live on at least one platform; cancel the remaining targets instead.');
  run('DELETE FROM targets WHERE post_id = ?', pid);
  run('DELETE FROM posts WHERE id = ?', pid);
  return { deleted: pid };
}

/**
 * Bulk import a content calendar. Columns (header names, case-insensitive):
 * date, time, platforms (x|linkedin|instagram:handle…, separated by | or ;), text, media (urls/paths/ids separated by |),
 * title, subreddit, first_comment, format, campaign, link. Empty date = goes into the queue and gets an optimal slot.
 */
export async function importCsv(text, { project, approval, dryRun = false, actor } = {}) {
  const rows = csvParse(text);
  const results = [];
  for (const [i, r] of rows.entries()) {
    try {
      const when = r.date ? `${r.date}${r.time ? ' ' + r.time : ''}` : (r.when || 'queue');
      const options = {};
      for (const k of ['title', 'subreddit', 'first_comment', 'link', 'privacy_level', 'tiktok_mode']) if (r[k]) options[k] = r[k];
      const input = {
        text: r.text || r.caption || r.body || '', platforms: (r.platforms || r.accounts || r.platform || '').split(/[|;]/).map((s) => s.trim()).filter(Boolean),
        media: (r.media || '').split('|').map((s) => s.trim()).filter(Boolean), when, options, format: r.format || 'auto',
        campaign: r.campaign || undefined, project: r.project || project, approval, source: 'import', actor,
      };
      if (dryRun) {
        const accts = resolveAccounts(input.platforms, input.project ? getProject(input.project)?.id : undefined);
        if (![undefined, '', 'queue', 'best', 'auto', 'now'].includes(when) && !parseWhen(when, 'UTC')) throw new Error(`Could not understand the time "${when}".`);
        results.push({ row: i + 2, ok: true, accounts: accts.map((a) => `${a.platform}:${a.handle}`), when });
      } else {
        const p = await createPost(input);
        results.push({ row: i + 2, ok: true, post_id: p.id, targets: p.targets.map((t) => ({ account: `${t.platform}:${t.handle}`, status: t.status, scheduled_at: t.scheduled_at })) });
      }
    } catch (e) {
      results.push({ row: i + 2, ok: false, error: e.message });
    }
  }
  return { imported: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}

/** After an account is reconnected: posts that failed only because the sign-in had died go back in the queue. */
export function resumeAfterReconnect(accountId) {
  const n = run("UPDATE targets SET status = 'queued', scheduled_at = NULL, slot_source = 'optimizer', attempts = 0, last_error = NULL, updated_at = ? WHERE account_id = ? AND status = 'needs_attention' AND last_error LIKE ?", nowIso(), accountId, `${REAUTH_NOTE}%`).changes;
  assignQueued({ accountId });
  kick();
  return n;
}

// ---------- pause and quiet days ----------
export const pauseState = () => getSetting('paused', null);
/** Stop (or restart) everything at once. Posts stay where they are; late ones are re-slotted afterwards. */
export function setPaused(on, { actor, reason } = {}) {
  mustAdmin(actor, 'pause publishing');
  setSetting('paused', on ? { at: nowIso(), by: actor?.name || actor?.email || 'this computer', reason: String(reason || '').slice(0, 120) } : null);
  event('info', on ? 'paused' : 'resumed', on ? 'All publishing is paused' : 'Publishing is back on');
  kick();
  return pauseState();
}

/** After quiet dates change: move posts primetime placed there, and report the ones placed by hand. */
export function applyQuietDates(projectId) {
  const project = getProject(projectId);
  const rows = all("SELECT t.id, t.account_id, t.scheduled_at, t.slot_source FROM targets t JOIN accounts a ON a.id = t.account_id WHERE a.project_id = ? AND t.status = 'scheduled'", project.id)
    .filter((t) => quietOn(project.quiet_dates, localDate(new Date(t.scheduled_at), project.timezone)));
  const auto = rows.filter((t) => t.slot_source === 'optimizer');
  for (const t of auto) run("UPDATE targets SET status = 'queued', scheduled_at = NULL WHERE id = ?", t.id);
  for (const a of new Set(auto.map((t) => t.account_id))) assignQueued({ accountId: a });
  return { moved: auto.length, yours: rows.length - auto.length };
}

// ---------- drafts ----------
const shapeDraft = (d) => ({ ...d, data: parseJson(d.data, {}) });
export const listDrafts = ({ project_id } = {}) => all('SELECT d.*, u.name author FROM drafts d LEFT JOIN users u ON u.id = d.user_id WHERE (? IS NULL OR d.project_id = ?) ORDER BY d.updated_at DESC LIMIT 200', project_id || null, project_id || null).map(shapeDraft);
export function saveDraft({ id: did, project_id, data, actor } = {}) {
  mustWrite(actor);
  const json = JSON.stringify(data || {});
  if (json.length > 200000) throw new Error('That draft is too long.');
  if (did && run('UPDATE drafts SET data = ?, updated_at = ? WHERE id = ?', json, nowIso(), did).changes) return shapeDraft(get('SELECT * FROM drafts WHERE id = ?', did));
  const nid = id('d_');
  run('INSERT INTO drafts(id, project_id, user_id, data, created_at, updated_at) VALUES(?,?,?,?,?,?)', nid, getProject(project_id)?.id || ensureDefaultProject().id, actor?.id || null, json, nowIso(), nowIso());
  return shapeDraft(get('SELECT * FROM drafts WHERE id = ?', nid));
}
export function deleteDraft(did, { actor } = {}) { mustWrite(actor); run('DELETE FROM drafts WHERE id = ?', did); }

/** Evergreen: re-queue posts marked evergreen once their recycle interval has passed. */
export function recycleEvergreen() {
  const rows = all(`SELECT p.id, p.recycle_after_days, MAX(t.published_at) last FROM posts p JOIN targets t ON t.post_id = p.id
    WHERE p.evergreen = 1 AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = t.account_id) GROUP BY p.id HAVING SUM(CASE WHEN t.status IN ('queued','scheduled','pending_approval','publishing') THEN 1 ELSE 0 END) = 0`);
  let n = 0;
  for (const r of rows) {
    if (!r.last || Date.now() - new Date(r.last) < (r.recycle_after_days || 60) * 864e5) continue;
    // Each post/account pair is unique, so a recycled run becomes a new post row (the evergreen flag moves to it).
    const src = get('SELECT * FROM posts WHERE id = ?', r.id);
    const np = id('post_');
    // Alternate versions take turns, so followers (and duplicate filters) don't see the same text again.
    const [next, ...variants] = parseJson(src.variants, []);
    run(`INSERT INTO posts(id, project_id, body, media_ids, format, campaign, source, priority, evergreen, recycle_after_days, notes, created_at, updated_at, created_by, pillar, variants)
         VALUES(?,?,?,?,?,?,'evergreen',?,1,?,?,?,?,?,?,?)`, np, src.project_id, next ?? src.body, src.media_ids, src.format, src.campaign, src.priority, src.recycle_after_days, `recycled from ${src.id}`, nowIso(), nowIso(), src.created_by, src.pillar, next ? JSON.stringify([...variants, src.body]) : null);
    run('UPDATE posts SET evergreen = 0 WHERE id = ?', src.id);
    for (const t of all("SELECT * FROM targets WHERE post_id = ? AND status = 'published'", r.id)) {
      run(`INSERT INTO targets(id, post_id, account_id, body_override, options, status, created_at, updated_at) VALUES(?,?,?,?,?,'queued',?,?)`, id('t_'), np, t.account_id, next ? null : t.body_override, t.options, nowIso(), nowIso());
    }
    n++;
  }
  if (n) assignQueued();
  return n;
}
