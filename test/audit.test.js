// Regressions found in the v0.3 audit. Each test failed on v0.2.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { home } from './helpers.js';
import { config } from '../src/config.js';
import { createServer, listen } from '../src/server.js';
import * as auth from '../src/auth.js';
import * as svc from '../src/service.js';
import { manualConnect } from '../src/connect.js';
import { upsertAccount, ensureDefaultProject, getAccount, updateAccount, ensureFresh } from '../src/accounts.js';
import { all, get, run } from '../src/db.js';
import { Worker } from '../src/worker.js';
import { handleMcp } from '../src/mcp.js';
import { drivers } from '../src/platforms/index.js';
import { PlatformError, http as call, csvParse } from '../src/util.js';
import { parseWhen, zonedParts } from '../src/time.js';
import { assertPublicUrl } from '../src/media.js';
import { invalidateModels, assignQueued } from '../src/optimizer.js';
import { observations } from '../src/analytics.js';

const owner = auth.createUser({ email: 'owner@oldport.ae', name: 'Owner', password: 'Harbour-lights-2027', role: 'owner' });
const editor = auth.createUser({ email: 'ed@oldport.ae', name: 'Ed', password: 'Lookout-pass-2027', role: 'editor' });
const [acct] = await manualConnect('mock', { name: 'oldport' });
const worker = new Worker({ browser: false });
const server = createServer({});
await listen(server);
test.after(() => server.close());
const base = `http://127.0.0.1:${config.port}`;
const key = (u, scope) => auth.createApiKey(u, { scope }).key;
const req = (p, k, opts = {}) => fetch(base + p, { method: opts.method || (opts.body ? 'POST' : 'GET'), headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
const status = (id) => get('SELECT * FROM targets WHERE post_id = ?', id);
const DAY = 864e5;

// ---------- security ----------
test('a malformed request path cannot crash the server', async () => {
  const code = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: config.port, path: '//', method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('error', reject); r.setTimeout(3000, () => reject(new Error('no answer'))); r.end();
  });
  assert.ok(code >= 400 && code < 500);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('a read-only key cannot mint a write key or change the account', async () => {
  const ro = key(owner, 'read');
  assert.equal((await req('/api/me/keys', ro, { body: { scope: 'write' } })).status, 403);
  assert.equal((await req('/api/me/2fa/begin', ro, { body: {} })).status, 403);
  assert.equal((await req('/api/state', ro)).status, 200);
});

test('editors cannot get around approval by rescheduling, editing or publishing over MCP', async () => {
  const k = key(editor, 'write');
  const p = await svc.createPost({ text: 'Needs approval', platforms: ['mock'], actor: editor });
  const tid = p.targets[0].id;
  assert.equal(p.targets[0].status, 'pending_approval');
  await req(`/api/targets/${tid}/reschedule`, k, { body: { when: 'best' } });
  assert.equal(status(p.id).status, 'pending_approval', 'moving it keeps it pending');
  const ctx = { user: auth.getUser(editor.id), scope: 'write' };
  const r = await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'publish_now', arguments: { id: p.id } } }, ctx);
  assert.equal(r.result.isError, true);
  assert.equal(status(p.id).status, 'pending_approval');
  // Once approved, an editor's text change has to be approved again.
  svc.approve([p.id]);
  assert.equal(status(p.id).status, 'scheduled');
  await req(`/api/posts/${p.id}`, k, { method: 'PATCH', body: { text: 'Something nobody approved' } });
  assert.equal(status(p.id).status, 'pending_approval');
  svc.cancel(p.id);
});

test('two MCP users at the same time keep their own permissions', async () => {
  const mk = (id, text) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'schedule_batch', arguments: { posts: [{ text: `${text} 1`, platforms: ['mock'] }, { text: `${text} 2`, platforms: ['mock'] }] } } });
  await Promise.all([
    handleMcp(mk(1, 'From the editor'), { user: auth.getUser(editor.id), scope: 'write' }),
    handleMcp(mk(2, 'From the owner'), { user: auth.getUser(owner.id), scope: 'write' }),
  ]);
  const rows = all("SELECT p.body, p.created_by, t.status FROM posts p JOIN targets t ON t.post_id = p.id WHERE p.body LIKE 'From the%'");
  assert.equal(rows.length, 4);
  for (const r of rows) {
    const ed = r.body.startsWith('From the editor');
    assert.equal(r.created_by, ed ? editor.id : owner.id, r.body);
    assert.equal(r.status === 'pending_approval', ed, r.body);
  }
});

test('bot tokens in URLs never reach error messages', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"ok":false}', { status: 400 });
  try {
    await assert.rejects(() => call('https://api.telegram.org/bot12345:SECRETTOKEN/sendMessage', { method: 'POST', json: {} }), (e) => !e.message.includes('SECRETTOKEN'));
    await assert.rejects(() => call('https://discord.com/api/webhooks/99/HOOKSECRET?wait=true', { method: 'POST', json: {} }), (e) => !e.message.includes('HOOKSECRET'));
  } finally { globalThis.fetch = real; }
});

test('private addresses stay blocked in every spelling', async () => {
  for (const u of ['http://[::ffff:127.0.0.1]/x.jpg', 'http://[::ffff:7f00:1]/x.jpg', 'http://[64:ff9b::7f00:1]/', 'http://2130706433/', 'http://169.254.169.254/', 'http://[fec0::1]/']) await assert.rejects(() => assertPublicUrl(u), /private|local/i, u);
});

test('viewers and editors do not see the alert webhook URL', async () => {
  run("INSERT INTO settings(key, value) VALUES('webhook_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify('https://discord.com/api/webhooks/1/secret'));
  const s = await (await req('/api/state', key(editor, 'read'))).json();
  assert.ok(!JSON.stringify(s).includes('/webhooks/1/secret'));
  run("DELETE FROM settings WHERE key = 'webhook_url'");
});

test('only admins can import files from the host computer', async () => {
  const f = path.join(home, '..', `pt-private-${process.pid}.png`);
  fs.writeFileSync(f, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  process.env.PRIMETIME_IMPORT_DIRS = path.dirname(f);
  try {
    await assert.rejects(() => svc.createPost({ text: 'x', platforms: ['mock'], media: [f], actor: auth.getUser(editor.id) }), /admin/i);
    const ok = await svc.createPost({ text: 'with local file', platforms: ['mock'], media: [f], actor: auth.getUser(owner.id) });
    assert.equal(ok.media.length, 1);
    svc.cancel(ok.id);
  } finally { delete process.env.PRIMETIME_IMPORT_DIRS; fs.rmSync(f, { force: true }); }
});

// ---------- publishing reliability ----------
test('a rate limit on the final call is retried, not failed', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } });
  try { await assert.rejects(() => call('https://x.test/', { method: 'POST', json: {}, commit: true }), (e) => e.retryable && !e.ambiguous); }
  finally { globalThis.fetch = real; }
});

test('a thread that breaks halfway resumes instead of posting the first part twice', async () => {
  const real = globalThis.fetch;
  const a = upsertAccount(ensureDefaultProject().id, { platform: 'x', external_id: 'x1', handle: 'oldport', display_name: 'Old Port', credentials: { access_token: 't' }, token_expires_at: null, meta: {} });
  const sent = []; let fail = true;
  globalThis.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    if (body.text === 'two' && fail) { fail = false; return new Response('{}', { status: 429 }); }
    sent.push(body);
    return new Response(JSON.stringify({ data: { id: `tw${sent.length}` } }), { status: 201 });
  };
  try {
    const p = await svc.createPost({ text: 'one\n---\ntwo\n---\nthree', accounts: [a.id], when: 'now' });
    await worker.publishDue();
    assert.equal(status(p.id).status, 'scheduled', 'waits for a retry');
    run('UPDATE targets SET scheduled_at = ? WHERE post_id = ?', new Date(Date.now() - 1000).toISOString(), p.id);
    await worker.publishDue();
    assert.equal(status(p.id).status, 'published');
    assert.deepEqual(sent.map((s) => s.text), ['one', 'two', 'three']);
    assert.equal(sent[1].reply.in_reply_to_tweet_id, 'tw1');
    assert.equal(status(p.id).external_id, 'tw1');
  } finally { globalThis.fetch = real; }
});

test('TikTok: losing the status check after upload never re-uploads', async () => {
  const real = globalThis.fetch; let inits = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('creator_info')) return Response.json({ data: { privacy_level_options: ['PUBLIC_TO_EVERYONE'] }, error: { code: 'ok' } });
    if (u.includes('/video/init')) { inits++; return Response.json({ data: { publish_id: 'v_1', upload_url: 'https://up.test/1' }, error: { code: 'ok' } }); }
    if (u.includes('up.test')) return new Response('', { status: 201 });
    return new Response('{}', { status: 503 });
  };
  process.env.PRIMETIME_FAST = '1';
  const f = path.join(home, 'clip.mp4'); fs.writeFileSync(f, Buffer.alloc(2048));
  try {
    const r = await drivers.tiktok.publish({ creds: { access_token: 't' }, body: 'hi', options: {}, media: [{ kind: 'video', bytes: 2048, path: f, mime: 'video/mp4' }] });
    assert.equal(r.extra.publish_id, 'v_1');
    assert.equal(inits, 1);
  } finally { globalThis.fetch = real; delete process.env.PRIMETIME_FAST; }
});

test('a network blip while refreshing a token does not disconnect the account', async () => {
  const a = upsertAccount(ensureDefaultProject().id, { platform: 'mock', external_id: 'blip', handle: 'blip', credentials: { token: 'a' }, token_expires_at: new Date(Date.now() - 1000).toISOString(), meta: {} });
  drivers.mock.refresh = async () => { throw new PlatformError('Network error', { retryable: true }); };
  try {
    await assert.rejects(() => ensureFresh(getAccount(a.id, true)));
    assert.equal(getAccount(a.id).status, 'active');
    let n = 0;
    drivers.mock.refresh = async () => { n++; await new Promise((r) => setTimeout(r, 20)); return { credentials: { token: `b${n}` }, token_expires_at: new Date(Date.now() + DAY).toISOString() }; };
    await Promise.all([1, 2, 3].map(() => ensureFresh(getAccount(a.id, true))));
    assert.equal(n, 1, 'single-use refresh tokens are spent once');
  } finally { delete drivers.mock.refresh; run('DELETE FROM accounts WHERE id = ?', a.id); }
});

test('posts interrupted by a crash a minute ago are surfaced, not stuck', async () => {
  const p = await svc.createPost({ text: 'interrupted', platforms: ['mock'] });
  run("UPDATE targets SET status = 'publishing', locked_at = ? WHERE post_id = ?", new Date(Date.now() - 60e3).toISOString(), p.id);
  const w = new Worker({ browser: false }); w.start(); w.stop();
  assert.equal(status(p.id).status, 'needs_attention');
  svc.cancel(p.id);
});

test('reconnecting an account puts its stuck posts back in the queue', async () => {
  const [a] = await manualConnect('mock', { name: 'reco' });
  const p = await svc.createPost({ text: 'auth died', accounts: [a.id], when: 'now' });
  const orig = drivers.mock.publish;
  drivers.mock.publish = async () => { throw new PlatformError('token expired', { auth: true, status: 401 }); };
  try { await worker.publishDue(); } finally { drivers.mock.publish = orig; }
  assert.equal(getAccount(a.id).status, 'reauth');
  assert.equal(status(p.id).status, 'needs_attention');
  await manualConnect('mock', { name: 'reco' });
  assert.equal(status(p.id).status, 'scheduled');
  svc.cancel(p.id);
});

test('a post whose image was deleted is held, not posted without it', async () => {
  const p = await svc.createPost({ text: 'see picture', platforms: ['mock'], when: 'now' });
  run('UPDATE posts SET media_ids = ? WHERE id = ?', '["m_gone"]', p.id);
  await worker.publishDue();
  assert.notEqual(status(p.id).status, 'published');
  svc.cancel(p.id);
});

// ---------- scheduling ----------
test('every-other-day cadence counts what already went out', async () => {
  const [a] = await manualConnect('mock', { name: 'slow' });
  updateAccount(a.id, { cadence_per_day: 0.25, min_gap_minutes: 60, active_hours: '0-24' });
  const old = await svc.createPost({ text: 'went out earlier', accounts: [a.id] });
  run("UPDATE targets SET status = 'published', published_at = ? WHERE post_id = ?", new Date(Date.now() - DAY).toISOString(), old.id);
  const p = await svc.createPost({ text: 'next one', accounts: [a.id] });
  assert.ok(new Date(status(p.id).scheduled_at) - Date.now() > 1.5 * DAY, `came too soon: ${status(p.id).scheduled_at}`);
});

test('active hours can run past midnight', async () => {
  const [a] = await manualConnect('mock', { name: 'night' });
  updateAccount(a.id, { active_hours: '20-2' });
  const p = await svc.createPost({ text: 'late night', accounts: [a.id] });
  const t = status(p.id);
  assert.equal(t.status, 'scheduled');
  const h = zonedParts(new Date(t.scheduled_at), 'Asia/Dubai').hour;
  assert.ok(h >= 20 || h < 2, String(h));
});

test('bad account settings are refused', () => {
  for (const bad of [{ cadence_per_day: -1 }, { cadence_per_day: 'lots' }, { cadence_per_day: 500 }, { min_gap_minutes: NaN }, { status: 'whatever' }, { active_hours: '9-9' }, { active_hours: '7-99' }]) assert.throws(() => updateAccount(acct.id, bad), JSON.stringify(bad));
});

test('times with seconds use the brand time zone; impossible dates are refused', () => {
  assert.equal(parseWhen('2026-12-24 19:30:00', 'Asia/Dubai').toISOString(), '2026-12-24T15:30:00.000Z');
  assert.equal(parseWhen('2026-02-31 10:00', 'Asia/Dubai'), null);
  assert.equal(parseWhen('2026-12-24 27:00', 'Asia/Dubai'), null);
});

test('calendars saved by Excel import (BOM, semicolons)', () => {
  assert.equal(csvParse('\ufeffdate,text\n2026-12-24,Hi')[0].date, '2026-12-24');
  assert.deepEqual(csvParse('date;text\n2026-12-24;"Hi; there"')[0], { date: '2026-12-24', text: 'Hi; there' });
});

test('an hour-old post does not drag the timing model down', async () => {
  const [a] = await manualConnect('mock', { name: 'fresh' });
  const mk = async (text, hoursAgo, rows) => {
    const p = await svc.createPost({ text, accounts: [a.id] });
    const t = status(p.id);
    run("UPDATE targets SET status = 'published', published_at = ? WHERE id = ?", new Date(Date.now() - hoursAgo * 36e5).toISOString(), t.id);
    for (const [age, views] of rows) run('INSERT INTO metrics(target_id, collected_at, age_hours, views, likes, source) VALUES(?,?,?,?,?,?)', t.id, new Date().toISOString(), age, views, 1, 'api');
  };
  await mk('mature A', 200, [[1, 20], [24, 1000], [168, 4000]]);
  await mk('mature B', 60, [[1, 20], [24, 1000]]);
  await mk('brand new', 2, [[1, 20]]);
  invalidateModels();
  const o = observations(a.id);
  assert.equal(o.length, 2, 'the new post waits until it has a day of data');
  assert.ok(Math.abs(o[0].lift - o[1].lift) < 0.01, 'posts are compared at the same age');
  assignQueued();
});
