// The one place that creates and changes posts. Dashboard API, MCP tools and CLI all call this.
import { all, get, run, tx, event } from './db.js';
import { id, nowIso, parseJson, csvParse } from './util.js';
import { ensureDefaultProject, getProject, resolveAccounts, getAccount } from './accounts.js';
import { resolveMediaRefs, getMediaMany } from './media.js';
import { lintPost } from './lint.js';
import { assignQueued, pickBestSlot, invalidateModels } from './optimizer.js';
import { parseWhen } from './time.js';
import { getSetting } from './db.js';

const ACTIVE = ['pending_approval', 'queued', 'scheduled'];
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
  return { status: 'scheduled', scheduled_at: at.toISOString(), slot_source: 'manual' };
}

export async function createPost(input) {
  const project = input.project ? getProject(input.project) : ensureDefaultProject();
  if (!project) throw new Error(`Unknown project "${input.project}"`);
  const body = String(input.text ?? input.body ?? '');
  const refs = input.accounts?.length ? input.accounts : input.platforms;
  if (!refs || (Array.isArray(refs) && !refs.length)) throw new Error('Say where to post: accounts (ids or "platform:handle") or platforms (e.g. ["x","linkedin"]).');
  const accounts = resolveAccounts(refs, input.project ? project.id : undefined);
  if (!accounts.length) throw new Error('No matching connected accounts.');
  const media = await resolveMediaRefs(input.media || input.media_ids || []);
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
  const actor = input.actor;
  if (actor && actor.role === 'viewer') throw Object.assign(new Error('Viewers can\'t create posts.'), { status: 403 });
  const editorGate = actor && actor.role === 'editor' && getSetting('editor_requires_approval', true);
  const needsApproval = editorGate || input.approval === 'required' || (input.approval !== 'auto' && project.require_approval);
  const pid = id('post_');
  const now = nowIso();
  const notBefore = input.not_before ? parseWhen(input.not_before, project.timezone)?.toISOString() : null;
  tx(() => {
    run(`INSERT INTO posts(id, project_id, body, media_ids, format, campaign, source, priority, evergreen, recycle_after_days, notes, created_at, updated_at, created_by)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, pid, project.id, body, JSON.stringify(media.map((m) => m.id)), input.format || 'auto', input.campaign || null,
    input.source || 'api', input.priority || 0, input.evergreen ? 1 : 0, input.recycle_after_days || null, input.notes || null, now, now, actor?.id || null);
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
  return { ...p, media_ids: parseJson(p.media_ids, []), media: getMediaMany(parseJson(p.media_ids, [])).map(({ path, public_token, ...m }) => m), targets };
}

function shapeTarget(t) {
  const { locked_at, ...rest } = t;
  return { ...rest, options: parseJson(t.options, {}), extra: parseJson(t.extra, null) };
}

/** Calendar/list view: one row per target. */
export function listTargets({ status, from, to, account_id, project_id, campaign, q, limit = 500 } = {}) {
  const where = [], args = [];
  if (q) { where.push('(COALESCE(t.body_override, p.body) LIKE ? OR p.campaign LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  if (status) { const s = [].concat(status); where.push(`t.status IN (${s.map(() => '?').join(',')})`); args.push(...s); }
  if (from) { where.push('COALESCE(t.published_at, t.scheduled_at) >= ?'); args.push(new Date(from).toISOString()); }
  if (to) { where.push('COALESCE(t.published_at, t.scheduled_at) <= ?'); args.push(new Date(to).toISOString()); }
  if (account_id) { where.push('t.account_id = ?'); args.push(account_id); }
  if (project_id) { where.push('p.project_id = ?'); args.push(project_id); }
  if (campaign) { where.push('p.campaign = ?'); args.push(campaign); }
  const rows = all(`SELECT t.*, a.platform, a.handle, a.driver, p.body, p.media_ids, p.campaign, p.format, p.project_id, p.created_by,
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

export async function updatePost(pid, patch) {
  const p = get('SELECT * FROM posts WHERE id = ?', pid);
  if (!p) throw new Error('Post not found');
  const targets = all('SELECT * FROM targets WHERE post_id = ?', pid);
  const editable = targets.filter((t) => ACTIVE.includes(t.status) || t.status === 'failed' || t.status === 'needs_attention');
  if (!editable.length) throw new Error('Nothing left to edit: every target is published or cancelled.');
  const now = nowIso();
  if (patch.text !== undefined || patch.media !== undefined) {
    const media = patch.media !== undefined ? await resolveMediaRefs(patch.media) : getMediaMany(parseJson(p.media_ids, []));
    const body = patch.text !== undefined ? String(patch.text) : p.body;
    for (const t of editable) {
      const a = getAccount(t.account_id);
      const text = overrideFor(patch.overrides, a) ?? (t.body_override && patch.text === undefined ? t.body_override : body);
      const l = lintPost({ platform: a.platform, body: text, media, options: parseJson(t.options, {}) });
      if (l.errors.length && !patch.force) throw new Error(`${a.platform}:${a.handle}: ${l.errors.join(' ')}`);
    }
    run('UPDATE posts SET body = ?, media_ids = ?, updated_at = ? WHERE id = ?', body, JSON.stringify(media.map((m) => m.id)), now, pid);
    for (const t of editable) {
      const a = getAccount(t.account_id);
      const o = overrideFor(patch.overrides, a);
      if (o !== undefined) run('UPDATE targets SET body_override = ?, updated_at = ? WHERE id = ?', o === body ? null : o, now, t.id);
      else if (patch.text !== undefined) run('UPDATE targets SET body_override = NULL, updated_at = ? WHERE id = ?', now, t.id);
    }
  }
  if (patch.options) for (const t of editable) run('UPDATE targets SET options = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...parseJson(t.options, {}), ...patch.options }), now, t.id);
  if (patch.campaign !== undefined) run('UPDATE posts SET campaign = ? WHERE id = ?', patch.campaign, pid);
  if (patch.when !== undefined) for (const t of editable) reschedule(t.id, patch.when, { window_hours: patch.window_hours });
  kick();
  return getPost(pid);
}

export function reschedule(targetId, when, { window_hours } = {}) {
  const t = get('SELECT * FROM targets WHERE id = ?', targetId);
  if (!t) throw new Error('Target not found');
  if (['published', 'publishing'].includes(t.status)) throw new Error('Already published.');
  const a = getAccount(t.account_id);
  const tz = get('SELECT timezone FROM projects p JOIN posts x ON x.project_id = p.id WHERE x.id = ?', t.post_id)?.timezone || a.tz;
  run("UPDATE targets SET status = 'queued', scheduled_at = NULL WHERE id = ?", targetId);
  const tm = timing(when, a, { window_hours, not_before: t.not_before, tz });
  run('UPDATE targets SET status = ?, scheduled_at = ?, slot_source = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?', tm.status, tm.scheduled_at, tm.slot_source, nowIso(), targetId);
  if (tm.status === 'queued') assignQueued({ accountId: a.id });
  kick();
  return shapeTarget(get('SELECT * FROM targets WHERE id = ?', targetId));
}

export function cancel(ref) {
  const n = targetsOf(ref).filter((t) => ACTIVE.includes(t.status) || ['failed', 'needs_attention'].includes(t.status))
    .map((t) => run("UPDATE targets SET status = 'cancelled', updated_at = ? WHERE id = ?", nowIso(), t.id)).length;
  kick();
  return { cancelled: n };
}

export function listCampaigns() {
  return all(`SELECT p.campaign, COUNT(DISTINCT p.id) posts, SUM(t.status = 'published') published, SUM(t.status IN ('queued','scheduled','pending_approval')) upcoming,
      MIN(COALESCE(t.published_at, t.scheduled_at)) first_at, MAX(COALESCE(t.published_at, t.scheduled_at)) last_at
    FROM posts p JOIN targets t ON t.post_id = p.id WHERE p.campaign IS NOT NULL AND p.campaign != '' GROUP BY p.campaign ORDER BY last_at DESC`);
}

export function approve(refs) {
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

export function retry(ref) {
  let n = 0;
  for (const t of targetsOf(ref).filter((x) => ['failed', 'needs_attention'].includes(x.status))) {
    run("UPDATE targets SET status = 'scheduled', scheduled_at = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ?", nowIso(), nowIso(), t.id);
    n++;
  }
  kick();
  return { retried: n };
}

export function publishNow(ref) {
  let n = 0;
  for (const t of targetsOf(ref).filter((x) => ['queued', 'scheduled', 'pending_approval', 'failed'].includes(x.status))) {
    run("UPDATE targets SET status = 'scheduled', scheduled_at = ?, slot_source = 'now', attempts = 0, updated_at = ? WHERE id = ?", nowIso(), nowIso(), t.id);
    n++;
  }
  kick();
  return { publishing: n };
}

/** For "needs attention" posts that actually went live (or were posted by hand). */
export function markPublished(targetId, { url, external_id } = {}) {
  run("UPDATE targets SET status = 'published', external_url = COALESCE(?, external_url), external_id = COALESCE(?, external_id), published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?",
    url, external_id, nowIso(), nowIso(), targetId);
  invalidateModels();
  return shapeTarget(get('SELECT * FROM targets WHERE id = ?', targetId));
}

export function deletePost(pid) {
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
        const accts = resolveAccounts(input.platforms);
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

/** Evergreen: re-queue posts marked evergreen once their recycle interval has passed. */
export function recycleEvergreen() {
  const rows = all(`SELECT p.id, p.recycle_after_days, MAX(t.published_at) last FROM posts p JOIN targets t ON t.post_id = p.id
    WHERE p.evergreen = 1 GROUP BY p.id HAVING SUM(CASE WHEN t.status IN ('queued','scheduled','pending_approval','publishing') THEN 1 ELSE 0 END) = 0`);
  let n = 0;
  for (const r of rows) {
    if (!r.last || Date.now() - new Date(r.last) < (r.recycle_after_days || 60) * 864e5) continue;
    // Each post/account pair is unique, so a recycled run becomes a new post row (the evergreen flag moves to it).
    const src = get('SELECT * FROM posts WHERE id = ?', r.id);
    const np = id('post_');
    run(`INSERT INTO posts(id, project_id, body, media_ids, format, campaign, source, priority, evergreen, recycle_after_days, notes, created_at, updated_at)
         VALUES(?,?,?,?,?,?,'evergreen',?,1,?,?,?,?)`, np, src.project_id, src.body, src.media_ids, src.format, src.campaign, src.priority, src.recycle_after_days, `recycled from ${src.id}`, nowIso(), nowIso());
    run('UPDATE posts SET evergreen = 0 WHERE id = ?', src.id);
    for (const t of all("SELECT * FROM targets WHERE post_id = ? AND status = 'published'", r.id)) {
      run(`INSERT INTO targets(id, post_id, account_id, body_override, options, status, created_at, updated_at) VALUES(?,?,?,?,?,'queued',?,?)`, id('t_'), np, t.account_id, t.body_override, t.options, nowIso(), nowIso());
    }
    n++;
  }
  if (n) assignQueued();
  return n;
}
