import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, VERSION } from './config.js';
import { all, getSetting, setSetting } from './db.js';
import { log, htmlEscape } from './util.js';
import * as auth from './auth.js';
import { handleMcp } from './mcp.js';
import * as svc from './service.js';
import * as acc from './accounts.js';
import { startConnect, finishConnect, manualConnect, connectCatalog } from './connect.js';
import { saveStream, importUrl, getMedia, listMedia, hasFfmpeg, getMediaMany, updateMedia, deleteMedia } from './media.js';
import { lintPost, THREADABLE } from './lint.js';
import { bestTimes, runway, assignQueued } from './optimizer.js';
import { insights, overviewStats, recordMetrics, accountInsights, hashtagStats, campaignReport, growth } from './analytics.js';
import { autopilotStatus, setAutopilot, fillProject } from './autopilot.js';
import { buildReport, reportHtml, exportCsv, digest } from './report.js';
import { backupNow, lastBackup } from './backup.js';
import { notify } from './notify.js';
import { appCredStatus, setAppCreds } from './secrets.js';
import { listFeeds, addFeed, removeFeed } from './feeds.js';
import { runSkill, aiConfig, setAiConfig } from './ai.js';
import { SKILL_LIST } from './skills.js';
import { SPECS } from './platforms/specs.js';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/styles.css': 'styles.css', '/favicon.svg': 'favicon.svg' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const CSP = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'";
function securityHeaders(res, { csp = CSP } = {}) {
  res.setHeader('content-security-policy', csp);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  if (config.publicUrl.startsWith('https://')) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
}

function send(res, status, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(status, { 'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}
const html = (res, status, body) => send(res, status, body, { 'content-type': 'text/html; charset=utf-8' });

/** Send a file with byte ranges, which video players and Meta's downloader use. */
function sendFile(req, res, m, headers = {}) {
  const st = m && fs.statSync(m.path, { throwIfNoEntry: false });
  if (!st) return send(res, 404, 'not found');
  const base = { 'content-type': m.mime, 'accept-ranges': 'bytes', ...headers };
  let start = 0, end = st.size - 1, status = 200;
  const range = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = +range[1]; if (range[2]) end = Math.min(+range[2], end); } else start = Math.max(0, st.size - +range[2]); // "-500" is the last 500 bytes
    if (start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    status = 206; base['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  res.writeHead(status, { ...base, 'content-length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(m.path, { start, end }).on('error', () => res.destroy()).pipe(res);
}

async function readBody(req, limit = 10 * 1024 * 1024) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpError(413, 'Body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) {
  const t = await readBody(req);
  if (!t) return {};
  try { return JSON.parse(t); } catch { throw new HttpError(400, 'Invalid JSON'); }
}
async function readForm(req) {
  const t = await readBody(req, 64 * 1024);
  if ((req.headers['content-type'] || '').includes('application/json')) { try { return JSON.parse(t || '{}'); } catch { throw new HttpError(400, 'Invalid JSON'); } }
  return Object.fromEntries(new URLSearchParams(t));
}

const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip']
  && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || ''); // a website pointing its own name at 127.0.0.1 is not you

function compactAccount(a) {
  return { id: a.id, project_id: a.project_id, platform: a.platform, handle: a.handle, display_name: a.display_name, driver: a.driver, status: a.status, last_error: a.last_error, tz: a.tz, audience_tz: a.audience_tz, cadence_per_day: a.cadence_per_day, min_gap_minutes: a.min_gap_minutes, active_hours: a.active_hours, token_expires_at: a.token_expires_at, browser_mode: a.meta?.browser_mode, boards: a.meta?.boards, board_id: a.meta?.board_id };
}

const SETTING_KEYS = ['webhook_url', 'queue_low_days', 'max_late_hours', 'notify_published', 'auto_backup', 'weekly_digest'];
const ADMIN_SETTINGS = ['webhook_url']; // often contains a secret

function need(ctx, role) {
  if (!auth.atLeast(ctx.user, role)) throw new HttpError(403, `This needs the ${role} role.`);
  if (auth.rank(role) >= auth.rank('editor') && ctx.scope !== 'write') throw new HttpError(403, 'This key is read-only.');
}

function checkSettings(b) {
  if (b.webhook_url && !/^https?:\/\/\S+$/.test(b.webhook_url)) throw new HttpError(400, 'The alert address must start with https://');
  for (const [k, lo, hi] of [['queue_low_days', 0, 90], ['max_late_hours', 1, 720]]) if (k in b && !(Number(b[k]) >= lo && Number(b[k]) <= hi)) throw new HttpError(400, `${k.replace(/_/g, ' ')} must be between ${lo} and ${hi}.`);
}

async function api(req, res, url, ctx, worker) {
  const p = url.pathname;
  const m = (re) => p.match(re);
  const q = Object.fromEntries(url.searchParams);
  const M = req.method;
  const U = ctx.user;
  const A = (action, detail) => auth.audit(U.id, action, detail, req);
  let r;

  // ---- me ----
  // Keys act for you; they can't be used to make more keys, change your password or touch two-step sign-in.
  if (p.startsWith('/api/me') && M !== 'GET' && ctx.via !== 'session') throw new HttpError(403, 'Sign in to the dashboard to change your account.');
  if (p === '/api/me' && M === 'GET') return send(res, 200, { ...auth.publicUser(U), needs_2fa_setup: auth.needs2faSetup(U) });
  if (p === '/api/me' && M === 'PATCH') { const b = await readJson(req); return send(res, 200, auth.updateUser(U, U.id, { name: b.name })); }
  if (p === '/api/me/password' && M === 'POST') {
    const b = await readJson(req);
    auth.changePassword(U, b.current, b.next, { keepSessionHash: ctx.session?.id_hash });
    A('password.changed');
    return send(res, 200, { ok: true });
  }
  if (p === '/api/me/2fa/begin' && M === 'POST') return send(res, 200, auth.totpBegin(U));
  if (p === '/api/me/2fa/enable' && M === 'POST') { const b = await readJson(req); const codes = auth.totpEnable(U, b.code); A('2fa.enabled'); return send(res, 200, { recovery_codes: codes }); }
  if (p === '/api/me/2fa/disable' && M === 'POST') { const b = await readJson(req); auth.totpDisable(U, b.password); A('2fa.disabled'); return send(res, 200, { ok: true }); }
  if (p === '/api/me/sessions' && M === 'GET') return send(res, 200, auth.listSessions(U.id, ctx.session?.id_hash));
  if ((r = m(/^\/api\/me\/sessions\/(\w+)$/)) && M === 'DELETE') { auth.revokeSession(U.id, r[1]); A('session.revoked'); return send(res, 200, { ok: true }); }
  if (p === '/api/me/sessions/others' && M === 'POST') { auth.revokeUserSessions(U.id, ctx.session?.id_hash); A('session.revoked_all'); return send(res, 200, { ok: true }); }
  if (p === '/api/me/keys' && M === 'GET') return send(res, 200, auth.listApiKeys(U.id));
  if (p === '/api/me/keys' && M === 'POST') { const b = await readJson(req); const k = auth.createApiKey(U, b); A('api_key.created', `${k.name} (${k.scope})`); return send(res, 201, k); }
  if ((r = m(/^\/api\/me\/keys\/([\w-]+)$/)) && M === 'DELETE') { auth.revokeApiKey(U.id, r[1]); A('api_key.revoked', r[1]); return send(res, 200, { ok: true }); }
  if (p === '/api/me/connections' && M === 'GET') return send(res, 200, auth.listConnections(U.id));
  if (p === '/api/me/connections' && M === 'DELETE') { auth.revokeConnections(U.id, q.client); A('oauth.revoked', q.client || 'all'); return send(res, 200, { ok: true }); }

  if (auth.needs2faSetup(U) && !(p === '/api/state' && M === 'GET')) throw new HttpError(403, 'Turn on two-step sign-in first (Account page). Your workspace requires it for admins.');

  if (p === '/api/state' && M === 'GET') {
    const admin = auth.atLeast(U, 'admin');
    const ai = aiConfig();
    return send(res, 200, {
      version: VERSION, publicUrl: config.publicUrl, localUrl: config.localUrl, defaultTz: config.defaultTz, ffmpeg: await hasFfmpeg(),
      me: { ...auth.publicUser(U), needs_2fa_setup: auth.needs2faSetup(U) },
      ai: { available: ai.available, provider: ai.provider, model: ai.model, base_url: admin ? ai.baseUrl : undefined }, skills: SKILL_LIST,
      browserWorker: !!worker?.browserEnabled, projects: acc.listProjects(), accounts: acc.listAccounts().map(compactAccount), catalog: connectCatalog(),
      appCreds: admin ? appCredStatus() : {}, settings: Object.fromEntries(SETTING_KEYS.filter((k) => admin || !ADMIN_SETTINGS.includes(k)).map((k) => [k, getSetting(k, null)])), security: auth.securitySettings(),
      runway: runway(), stats: overviewStats(), paused: svc.pauseState(),
      platforms: Object.fromEntries(Object.entries(SPECS).map(([k, s]) => [k, { name: s.name, color: s.color, maxChars: s.maxChars(), requiresMedia: !!s.requiresMedia, formats: s.formats, signal: s.signal, noMetrics: !!s.noMetrics, thread: THREADABLE.includes(k) }])),
    });
  }

  // ---- posts (read: viewer, write: editor) ----
  if (p === '/api/targets' && M === 'GET') return send(res, 200, svc.listTargets({ status: q.status ? q.status.split(',') : undefined, from: q.from, to: q.to, account_id: q.account, project_id: q.project, campaign: q.campaign, q: q.q, limit: Math.min(+q.limit || 500, 3000) }));
  if ((r = m(/^\/api\/targets\/([\w-]+)$/)) && M === 'GET') { const [t] = svc.listTargets({ id: r[1] }); if (!t) throw new HttpError(404, 'That post is gone.'); return send(res, 200, t); }
  if (p === '/api/campaigns' && M === 'GET') return send(res, 200, svc.listCampaigns({ project_id: q.project }));
  if (p === '/api/drafts' && M === 'GET') return send(res, 200, svc.listDrafts({ project_id: q.project }));
  if (p === '/api/drafts' && M === 'POST') { need(ctx, 'editor'); const b = await readJson(req); return send(res, 200, svc.saveDraft({ id: b.id, project_id: b.project_id, data: b.data, actor: U })); }
  if ((r = m(/^\/api\/drafts\/([\w-]+)$/)) && M === 'DELETE') { need(ctx, 'editor'); svc.deleteDraft(r[1], { actor: U }); return send(res, 200, { ok: true }); }
  if (p === '/api/campaign-report' && M === 'GET') return send(res, 200, campaignReport(q.name));
  if (p === '/api/posts' && M === 'POST') {
    need(ctx, 'editor');
    try { const post = await svc.createPost({ ...(await readJson(req)), source: 'dashboard', actor: U }); A('post.created', post.id); return send(res, 201, post); }
    catch (e) { if (e.status) throw e; return send(res, 422, { error: e.message, lint: e.lint }); }
  }
  if ((r = m(/^\/api\/posts\/([\w-]+)$/))) {
    if (M === 'GET') { const post = svc.getPost(r[1]); if (!post) throw new HttpError(404, 'That post is gone.'); return send(res, 200, post); }
    need(ctx, 'editor');
    if (M === 'PATCH') { const out = await svc.updatePost(r[1], await readJson(req), { actor: U }); A('post.updated', r[1]); return send(res, 200, out); }
    if (M === 'DELETE') { const out = svc.deletePost(r[1], { actor: U }); A('post.deleted', r[1]); return send(res, 200, out); }
  }
  if ((r = m(/^\/api\/targets\/([\w-]+)\/([\w-]+)$/)) && M === 'POST') {
    const [, tid, action] = r;
    need(ctx, action === 'approve' ? 'admin' : 'editor');
    const b = await readJson(req);
    const actions = {
      approve: () => svc.approve([tid], { actor: U }), cancel: () => svc.cancel(tid, { actor: U }), retry: () => svc.retry(tid, { actor: U }), 'publish-now': () => svc.publishNow(tid, { actor: U }),
      reschedule: () => svc.reschedule(tid, b.when, { window_hours: b.window_hours, actor: U }), 'mark-published': () => svc.markPublished(tid, { url: b.url, external_id: b.external_id, actor: U }),
      metrics: () => { recordMetrics(tid, b, 'manual'); return { ok: true }; },
    };
    if (!actions[action]) throw new HttpError(404, 'Unknown action');
    const out = actions[action]();
    A(`target.${action}`, tid);
    return send(res, 200, out);
  }
  if (p === '/api/bulk' && M === 'POST') {
    const b = await readJson(req);
    need(ctx, b.action === 'approve' ? 'admin' : 'editor');
    const fn = { approve: (id) => svc.approve([id], { actor: U }), cancel: (id) => svc.cancel(id, { actor: U }), retry: (id) => svc.retry(id, { actor: U }), queue: (id) => svc.reschedule(id, 'queue', { actor: U }) }[b.action];
    if (!fn) throw new HttpError(400, 'Unknown bulk action');
    let n = 0;
    for (const id of [].concat(b.ids || []).slice(0, 500)) { try { fn(id); n++; } catch { /* skip */ } }
    A(`bulk.${b.action}`, `${n} items`);
    return send(res, 200, { done: n });
  }
  if (p === '/api/lint' && M === 'POST') {
    const b = await readJson(req);
    const media = getMediaMany(b.media || []);
    const accts = b.accounts?.length ? acc.resolveAccounts(b.accounts) : [];
    return send(res, 200, Object.fromEntries(accts.map((a) => [a.id, lintPost({ platform: a.platform, body: b.overrides?.[a.platform] ?? b.overrides?.[a.id] ?? b.text ?? '', media, options: { ...(b.options || {}), ...(b.platform_options?.[a.platform] || {}) }, format: b.format, accountId: a.id })])));
  }

  // ---- media ----
  if (p === '/api/media' && M === 'GET') return send(res, 200, listMedia(+q.limit || 200).map(({ path: _p, public_token, ...x }) => x));
  if ((r = m(/^\/api\/media\/([\w-]+)\/raw$/)) && M === 'GET') {
    return sendFile(req, res, getMedia(r[1]), { 'cache-control': 'private, max-age=3600', 'content-disposition': 'inline' });
  }
  if (p === '/api/media' && M === 'POST') {
    need(ctx, 'editor');
    const len = Number(req.headers['content-length'] || 0);
    if (len > config.maxUploadMb * 1024 * 1024) throw new HttpError(413, `Files over ${config.maxUploadMb} MB aren't accepted.`);
    const mm = await saveStream(req, q.filename || 'upload', q.mime || req.headers['content-type']);
    const { path: _p, public_token, ...rest } = mm;
    return send(res, 201, rest);
  }
  if (p === '/api/media/url' && M === 'POST') { need(ctx, 'editor'); const b = await readJson(req); const mm = await importUrl(b.url); const { path: _p, public_token, ...rest } = mm; return send(res, 201, rest); }
  if ((r = m(/^\/api\/media\/([\w-]+)$/))) {
    need(ctx, 'editor');
    if (M === 'PATCH') { const { path: _p, public_token, ...rest } = updateMedia(r[1], await readJson(req)); return send(res, 200, rest); }
    if (M === 'DELETE') { deleteMedia(r[1]); return send(res, 200, { ok: true }); }
  }

  // ---- analysis ----
  if (p === '/api/best-times' && M === 'GET') { const a = acc.getAccount(q.account); if (!a) throw new HttpError(404, 'account'); return send(res, 200, bestTimes(a, { days: +q.days || 7, count: +q.count || 8 })); }
  if (p === '/api/insights' && M === 'GET') return send(res, 200, await insights({ account_id: q.account, project_id: q.project, days: +q.days || 90 }));
  if (p === '/api/growth' && M === 'GET') return send(res, 200, growth({ project_id: q.project, account_id: q.account, days: +q.days || 90 }));
  if (p === '/api/report' && M === 'GET') return send(res, 200, buildReport({ project_id: q.project, days: q.days }));
  if (p === '/api/export.csv' && M === 'GET') return send(res, 200, exportCsv({ project_id: q.project, days: q.days }), { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="primetime-results.csv"' });
  if (p === '/api/autopilot' && M === 'GET') return send(res, 200, autopilotStatus(q.project || acc.listProjects()[0].id));
  if (p === '/api/hashtags' && M === 'GET') return send(res, 200, hashtagStats({ account_ids: q.account ? [q.account] : [], platform: q.platform }).slice(0, 50));
  if (p === '/api/events' && M === 'GET') return send(res, 200, all('SELECT * FROM events ORDER BY id DESC LIMIT ?', Math.min(+q.limit || 100, 1000)));

  // ---- AI writing ----
  if ((r = m(/^\/api\/ai\/(\w+)$/)) && M === 'POST') {
    need(ctx, 'editor');
    const b = await readJson(req);
    if (r[1] === 'review' && !b.insights && b.account) b.insights = await accountInsights(b.account);
    return send(res, 200, await runSkill(r[1], b, { userId: U.id }));
  }
  if (p === '/api/import' && M === 'POST') { need(ctx, 'editor'); const b = await readJson(req); const out = await svc.importCsv(b.csv || '', { project: b.project, approval: b.approval, dryRun: !!b.dry_run, actor: U }); if (!b.dry_run) A('import', `${out.imported} rows`); return send(res, 200, out); }

  // ---- admin: accounts, settings, team ----
  need(ctx, 'admin');
  if (p === '/api/pause' && M === 'POST') { const b = await readJson(req); const out = svc.setPaused(!!b.paused, { reason: b.reason, actor: U }); A(b.paused ? 'publishing.paused' : 'publishing.resumed', b.reason); return send(res, 200, { paused: out }); }
  if (p === '/api/autopilot' && M === 'PATCH') { const b = await readJson(req); setAutopilot(b.project_id, b); A('autopilot.updated'); return send(res, 200, autopilotStatus(b.project_id)); }
  if (p === '/api/autopilot/run' && M === 'POST') { const b = await readJson(req); const out = await fillProject(b.project_id); A('autopilot.run', out.message); return send(res, 200, out); }
  if (p === '/api/backup' && M === 'GET') return send(res, 200, { last: lastBackup(), auto: getSetting('auto_backup', true) });
  if (p === '/api/backup' && M === 'POST') { const b = backupNow({ keep: 14 }); A('backup'); return send(res, 200, b); }
  if (p === '/api/webhook-test' && M === 'POST') { if (!getSetting('webhook_url') && !process.env.PRIMETIME_WEBHOOK) throw new HttpError(400, 'Save a webhook URL first.'); const ok = await notify('test', digest() || 'Test alert from primetime. This is where failures, approvals and low queues will show up.'); if (!ok) throw new HttpError(502, 'The webhook did not accept the message. Check the URL.'); return send(res, 200, { ok }); }
  if (p === '/api/settings' && M === 'PATCH') { const b = await readJson(req); checkSettings(b); for (const k of SETTING_KEYS) if (k in b) setSetting(k, b[k]); A('settings.updated', Object.keys(b).join(',')); return send(res, 200, { ok: true }); }
  if (p === '/api/security' && M === 'PATCH') { auth.setSecuritySettings(await readJson(req)); A('security.updated'); return send(res, 200, auth.securitySettings()); }
  if (p === '/api/ai-config' && M === 'PATCH') { const out = setAiConfig(await readJson(req)); A('ai.config'); return send(res, 200, out); }
  if (p === '/api/app-creds' && M === 'PUT') { const b = await readJson(req); setAppCreds(b); A('app_creds.updated', Object.keys(b).join(',')); return send(res, 200, appCredStatus()); }
  if (p === '/api/projects' && M === 'POST') { const out = acc.createProject(await readJson(req)); A('project.created', out.name); return send(res, 201, out); }
  if ((r = m(/^\/api\/projects\/([\w-]+)$/)) && M === 'PATCH') { const b = await readJson(req); let out = acc.updateProject(r[1], b); if ('quiet_dates' in b) out = { ...out, ...svc.applyQuietDates(out.id) }; A('project.updated', out.name); return send(res, 200, out); }
  if (r && M === 'DELETE') { acc.deleteProject(r[1]); A('project.removed', r[1]); return send(res, 200, { ok: true }); }
  if ((r = m(/^\/api\/accounts\/([\w-]+)$/))) {
    if (M === 'PATCH') {
      const b = await readJson(req);
      const meta = {};
      if (b.browser_mode) meta.browser_mode = b.browser_mode;
      if (b.board_id) meta.board_id = b.board_id;
      const out = acc.updateAccount(r[1], { ...b, ...(Object.keys(meta).length ? { meta } : {}) });
      assignQueued({ accountId: r[1] });
      return send(res, 200, compactAccount(out));
    }
    if (M === 'DELETE') { acc.deleteAccount(r[1]); A('account.removed', r[1]); return send(res, 200, { ok: true }); }
  }
  if (p === '/api/accounts/manual' && M === 'POST') { const b = await readJson(req); const out = (await manualConnect(b.platform, b.fields || {}, b.project_id)).map(compactAccount); A('account.connected', out.map((a) => `${a.platform}:${a.handle}`).join(',')); return send(res, 201, out); }
  if (p === '/api/accounts/browser' && M === 'POST') { const b = await readJson(req); const out = compactAccount(acc.addBrowserAccount(b)); A('account.connected', `${out.platform}:${out.handle} (chrome)`); return send(res, 201, out); }
  if (p === '/api/browser/login' && M === 'POST') {
    if (!worker?.browserEnabled) throw new HttpError(400, 'This primetime runs without a browser.');
    const b = await readJson(req);
    const { openLogin } = await import('./browser/driver.js');
    await openLogin(b.platform);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/feeds' && M === 'GET') return send(res, 200, listFeeds());
  if (p === '/api/feeds' && M === 'POST') { const out = await addFeed(await readJson(req)); A('feed.added', out.config.repo || out.config.url); return send(res, 201, out); }
  if ((r = m(/^\/api\/feeds\/([\w-]+)$/)) && M === 'DELETE') { removeFeed(r[1]); return send(res, 200, { ok: true }); }
  if (p === '/api/users' && M === 'GET') return send(res, 200, auth.listUsers());
  if ((r = m(/^\/api\/users\/([\w-]+)$/))) {
    if (M === 'PATCH') { const b = await readJson(req); const out = auth.updateUser(U, r[1], b); A('user.updated', `${out.email} ${JSON.stringify(b)}`); return send(res, 200, out); }
    if (M === 'DELETE') { auth.deleteUser(U, r[1]); A('user.removed', r[1]); return send(res, 200, { ok: true }); }
  }
  if (p === '/api/invites' && M === 'GET') return send(res, 200, auth.listInvites());
  if (p === '/api/invites' && M === 'POST') { const b = await readJson(req); const inv = auth.createInvite(U, b); A('invite.created', `${inv.role} ${inv.email || ''}`); return send(res, 201, inv); }
  if ((r = m(/^\/api\/invites\/(\w+)$/)) && M === 'DELETE') { auth.revokeInvite(r[1]); A('invite.revoked'); return send(res, 200, { ok: true }); }
  if (p === '/api/audit' && M === 'GET') return send(res, 200, auth.listAudit(Math.min(+q.limit || 200, 2000)));
  throw new HttpError(404, `No route ${M} ${p}`);
}

function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  const allowed = new Set([new URL(config.publicUrl).origin, new URL(config.localUrl).origin, `http://127.0.0.1:${config.port}`, `http://${req.headers.host}`, `https://${req.headers.host}`]);
  return allowed.has(o);
}

async function authRoutes(req, res, p) {
  if (p === '/api/auth/state' && req.method === 'GET') {
    const ctx = auth.authContext(req);
    const pending = !ctx && auth.sessionFromReq(req, { allowPending: true });
    return send(res, 200, { needsSetup: auth.countUsers() === 0, local: isLocal(req), user: ctx ? auth.publicUser(ctx.user) : null, totpPending: !!pending });
  }
  const b = await readJson(req);
  if (p === '/api/auth/setup') {
    if (auth.countUsers() > 0) throw new HttpError(409, 'Already set up. Sign in instead.');
    if (!isLocal(req)) throw new HttpError(403, 'Create the first account on the computer running primetime (localhost), or run "primetime init".');
    const u = auth.createUser({ email: b.email, name: b.name, password: b.password, role: 'owner' });
    auth.audit(u.id, 'signup', 'owner', req);
    const s = auth.createSession(u, req);
    return send(res, 200, { ok: true, user: auth.publicUser(u) }, { 'set-cookie': s.cookie });
  }
  if (p === '/api/auth/login') {
    try {
      const r = auth.login(b.email, b.password, req);
      return send(res, 200, { ok: true, totpRequired: r.totpRequired }, { 'set-cookie': r.session.cookie });
    } catch (e) { await new Promise((r2) => setTimeout(r2, 400)); throw e; }
  }
  if (p === '/api/auth/totp') { const s = auth.loginTotp(req, b.code); return send(res, 200, { ok: true }, { 'set-cookie': s.cookie }); }
  if (p === '/api/auth/logout') { auth.destroySession(req); return send(res, 200, { ok: true }, { 'set-cookie': auth.clearCookie() }); }
  if (p === '/api/auth/invite') { const info = auth.inviteInfo(b.code); if (!info) throw new HttpError(404, 'This invite link is invalid or has expired.'); return send(res, 200, info); }
  if (p === '/api/auth/signup') {
    const u = auth.acceptInvite(b.invite, b, req);
    const s = auth.createSession(u, req);
    return send(res, 201, { ok: true, user: auth.publicUser(u) }, { 'set-cookie': s.cookie });
  }
  throw new HttpError(404, 'Not found');
}

export function createServer({ worker } = {}) {
  return http.createServer(async (req, res) => {
    let p = '/';
    try {
      securityHeaders(res);
      // req.url is whatever the client typed; anything that isn't a plain path is refused, never thrown.
      let url;
      try { if (!/^\/(?!\/)/.test(req.url)) throw new Error(); url = new URL(req.url, config.localUrl); } catch { return send(res, 400, 'Bad request'); }
      p = url.pathname;
      if (p === '/healthz') return send(res, 200, { ok: true, version: VERSION });
      if (STATIC[p] && req.method === 'GET') {
        const f = path.join(WEB, STATIC[p]);
        return send(res, 200, fs.readFileSync(f), { 'content-type': TYPES[path.extname(f)], 'cache-control': 'no-cache' });
      }
      let r;
      if ((r = p.match(/^\/m\/([\w-]+)\/([\w-]+)\/[^/]+$/)) && ['GET', 'HEAD'].includes(req.method)) {
        const mm = getMedia(r[1]);
        return sendFile(req, res, mm?.public_token === r[2] ? mm : null);
      }
      if (p.startsWith('/.well-known/oauth-protected-resource')) return send(res, 200, auth.protectedResourceMetadata());
      if (p.startsWith('/.well-known/oauth-authorization-server') || p.startsWith('/.well-known/openid-configuration')) return send(res, 200, auth.authServerMetadata());
      if (p === '/register' && req.method === 'POST') {
        try { return send(res, 201, auth.registerClient(await readJson(req), req)); } catch (e) { return send(res, 400, { error: e.oauth || 'invalid_client_metadata', error_description: e.message }); }
      }
      if (p === '/authorize') {
        if (auth.countUsers() === 0) return html(res, 400, 'Create the first primetime account first.');
        const out = req.method === 'POST' ? auth.authorizeSubmit(await readForm(req), req) : auth.authorizePage(Object.fromEntries(url.searchParams));
        if (out.redirect) return send(res, 302, '', { location: out.redirect });
        if (out.formTarget) securityHeaders(res, { csp: CSP.replace("form-action 'self'", `form-action 'self' ${out.formTarget}`) });
        return html(res, out.status, out.html);
      }
      if (p === '/token' && req.method === 'POST') {
        const form = await readForm(req);
        const basic = (req.headers.authorization || '').match(/^Basic (.+)$/);
        if (basic && !form.client_id) form.client_id = Buffer.from(basic[1], 'base64').toString().split(':')[0];
        try { return send(res, 200, auth.tokenEndpoint(form)); } catch (e) { return send(res, 400, { error: e.oauth || 'invalid_request', error_description: e.message }); }
      }
      if ((r = p.match(/^\/oauth\/callback\/(\w+)$/))) {
        const ctx = auth.authContext(req);
        try {
          if (!ctx || !auth.atLeast(ctx.user, 'admin')) throw new Error('Sign in to primetime as an admin in this browser, then connect again.');
          const accounts = await finishConnect(r[1], Object.fromEntries(url.searchParams), ctx.user.id);
          auth.audit(ctx.user.id, 'account.connected', accounts.map((a) => `${a.platform}:${a.handle}`).join(','), req);
          assignQueued();
          return send(res, 302, '', { location: `/#accounts?connected=${encodeURIComponent(accounts.map((a) => `${a.platform}:${a.handle}`).join(','))}` });
        } catch (e) {
          return html(res, 400, `<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;padding:40px;max-width:640px"><h2>Connection failed</h2><p>${htmlEscape(e.message)}</p><p><a href="/#accounts">Back to accounts</a></p>`);
        }
      }

      // --- MCP endpoint
      if (p === '/mcp') {
        const ctx = auth.bearerAuth(req);
        if (!ctx) return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"` });
        if (req.method === 'GET') return send(res, 405, 'Use POST', { allow: 'POST, DELETE' });
        if (req.method === 'DELETE') return send(res, 200, '');
        if (req.method !== 'POST') return send(res, 405, '');
        const wait = auth.rateLimit(`mcp:${ctx.user.id}`, 600, 60e3);
        if (wait) return send(res, 429, { error: 'rate_limited' }, { 'retry-after': String(wait) });
        const msg = await readJson(req);
        const out = await handleMcp(msg, ctx);
        if (!out || (Array.isArray(out) && !out.length)) return send(res, 202, '');
        const headers = {};
        if (!Array.isArray(msg) && msg.method === 'initialize') headers['mcp-session-id'] = crypto.randomUUID();
        return send(res, 200, out, headers);
      }

      if (p.startsWith('/api/')) {
        if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Cross-site request blocked.');
        if (p.startsWith('/api/auth/')) {
          if (req.method !== 'GET' && req.headers['x-primetime'] !== '1') throw new HttpError(403, 'Missing x-primetime header');
          return await authRoutes(req, res, p);
        }
        const ctx = auth.authContext(req);
        if (!ctx) throw new HttpError(401, 'Sign in first');
        if (req.method !== 'GET' && ctx.via === 'session' && req.headers['x-primetime'] !== '1') throw new HttpError(403, 'Missing x-primetime header');
        return await api(req, res, url, ctx, worker);
      }

      if (p === '/report' && req.method === 'GET') {
        const ctx = auth.authContext(req);
        if (!ctx || ctx.via !== 'session') return send(res, 302, '', { location: '/' });
        if (auth.needs2faSetup(ctx.user)) return send(res, 302, '', { location: '/#account' });
        return html(res, 200, reportHtml(buildReport({ project_id: url.searchParams.get('project'), days: url.searchParams.get('days') })));
      }
      if ((r = p.match(/^\/connect\/(\w+)$/))) {
        const ctx = auth.authContext(req);
        if (!ctx || ctx.via !== 'session') return send(res, 302, '', { location: '/' });
        if (!auth.atLeast(ctx.user, 'admin')) return html(res, 403, 'Only admins can connect accounts.');
        try { return send(res, 302, '', { location: startConnect(r[1], url.searchParams.get('project'), ctx.user.id) }); }
        catch (e) { return html(res, 400, `<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;padding:40px;max-width:640px"><h2>Can't connect yet</h2><p>${htmlEscape(e.message)}</p><p><a href="/#settings">Open settings</a></p>`); }
      }
      return send(res, 404, 'Not found');
    } catch (e) {
      // Plain Errors are validation messages meant for the user; programming errors stay 500.
      const status = e.status || (e.name === 'PlatformError' ? 502 : ['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError'].includes(e.name) ? 500 : 400);
      if (status >= 500) log('error', `${req.method} ${p}:`, e.stack || e.message);
      if (!res.headersSent) send(res, status, { error: status >= 500 ? `Something went wrong: ${e.message}` : e.message, lint: e.lint });
    }
  });
}

export function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => { log('info', `dashboard on ${/localhost/.test(config.publicUrl) ? config.localUrl : config.publicUrl}  ·  MCP at ${config.publicUrl}/mcp`); resolve(server); });
  });
}
