import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from '../src/server.js';
import * as auth from '../src/auth.js';
import { manualConnect } from '../src/connect.js';
import { config } from '../src/config.js';
import { totpAt } from '../src/crypto.js';

const OWNER = { email: 'owner@oldport.ae', password: 'Harbour-lights-2027' };
const owner = auth.createUser({ ...OWNER, name: 'Owner', role: 'owner' });
const KEY = auth.createApiKey(owner, { name: 'test' }).key;
await manualConnect('mock', { name: 'oldport' });
const server = createServer();
await new Promise((r) => server.listen(config.port, '127.0.0.1', r));
const base = `http://127.0.0.1:${config.port}`;
test.after(() => server.close());

const rpc = (body, token = KEY) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const call = async (name, args, token) => (await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token)).json()).result;

/** A tiny browser: keeps the session cookie and sends the CSRF header. */
function browser() {
  let cookie = '';
  return async (path, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, redirect: 'manual', headers: { 'content-type': 'application/json', 'x-primetime': '1', ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0].endsWith('=') ? '' : sc.split(';')[0];
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers };
  };
}

test('security headers and auth state', async () => {
  const r = await fetch(`${base}/api/auth/state`);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const s = await r.json();
  assert.equal(s.needsSetup, false);
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
});

test('sign in, lockout on repeated wrong passwords, sign out', async () => {
  const b = browser();
  assert.equal((await b('/api/auth/login', { method: 'POST', body: { email: OWNER.email, password: 'nope-nope-nope' } })).status, 401);
  const ok = await b('/api/auth/login', { method: 'POST', body: OWNER });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; Path=\/; SameSite=Lax/);
  const st = await b('/api/state');
  assert.equal(st.data.me.role, 'owner');
  assert.equal(st.data.accounts.length, 1);
  const noCsrf = await fetch(`${base}/api/posts`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: ok.headers.get('set-cookie').split(';')[0] }, body: '{}' });
  assert.equal(noCsrf.status, 403);
  const evil = await b('/api/posts', { method: 'POST', body: {}, headers: { origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  await b('/api/auth/logout', { method: 'POST', body: {} });
  assert.equal((await b('/api/state')).status, 401);
  // lockout
  const victim = auth.createUser({ email: 'lock@oldport.ae', password: 'Correct-horse-27', role: 'viewer' });
  for (let i = 0; i < 8; i++) auth.getUser(victim.id) && await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-primetime': '1' }, body: JSON.stringify({ email: 'lock@oldport.ae', password: 'bad-password-' + i }) });
  const locked = await browser()('/api/auth/login', { method: 'POST', body: { email: 'lock@oldport.ae', password: 'Correct-horse-27' } });
  assert.ok([423, 429].includes(locked.status), `locked (${locked.status})`);
});

test('invites: sign up as editor; editor posts wait for approval; viewers are read-only', async () => {
  const o = browser();
  await o('/api/auth/login', { method: 'POST', body: OWNER });
  const inv = (await o('/api/invites', { method: 'POST', body: { role: 'editor', email: 'gautham@oldport.ae' } })).data;
  assert.match(inv.link, /#signup\?invite=/);
  const e = browser();
  assert.equal((await e('/api/auth/invite', { method: 'POST', body: { code: inv.code } })).data.role, 'editor');
  const wrongEmail = await e('/api/auth/signup', { method: 'POST', body: { invite: inv.code, email: 'x@y.com', password: 'Fine-password-27' } });
  assert.equal(wrongEmail.status, 400);
  const weak = await e('/api/auth/signup', { method: 'POST', body: { invite: inv.code, email: 'gautham@oldport.ae', password: 'short' } });
  assert.match(weak.data.error, /10 characters/);
  const ok = await e('/api/auth/signup', { method: 'POST', body: { invite: inv.code, email: 'gautham@oldport.ae', name: 'Gautham', password: 'Fine-password-27' } });
  assert.equal(ok.status, 201);
  const reuse = await browser()('/api/auth/signup', { method: 'POST', body: { invite: inv.code, email: 'gautham@oldport.ae', password: 'Fine-password-27' } });
  assert.equal(reuse.status, 400);
  const st = await e('/api/state');
  const post = await e('/api/posts', { method: 'POST', body: { text: 'Editor draft', accounts: [st.data.accounts[0].id], when: 'best' } });
  assert.equal(post.status, 201);
  assert.equal(post.data.targets[0].status, 'pending_approval');
  assert.equal((await e(`/api/targets/${post.data.targets[0].id}/approve`, { method: 'POST', body: {} })).status, 403);
  assert.equal((await e(`/api/targets/${post.data.targets[0].id}/publish-now`, { method: 'POST', body: {} })).status, 403);
  assert.equal((await e('/api/app-creds', { method: 'PUT', body: {} })).status, 403);
  assert.equal((await o(`/api/targets/${post.data.targets[0].id}/approve`, { method: 'POST', body: {} })).status, 200);
  // viewer
  const vInv = (await o('/api/invites', { method: 'POST', body: { role: 'viewer' } })).data;
  const v = browser();
  await v('/api/auth/signup', { method: 'POST', body: { invite: vInv.code, email: 'viewer@oldport.ae', password: 'Lookout-pass-2027' } });
  assert.equal((await v('/api/state')).status, 200);
  assert.equal((await v('/api/posts', { method: 'POST', body: { text: 'x', platforms: ['mock'] } })).status, 403);
  const audit = (await o('/api/audit')).data;
  assert.ok(audit.some((a) => a.action === 'signup'));
  assert.ok(audit.some((a) => a.action === 'target.approve'));
});

test('two-step sign-in with an authenticator code and a recovery code', async () => {
  auth.createUser({ email: 'twofa@oldport.ae', password: 'Two-factor-2027', role: 'admin' });
  const b = browser();
  await b('/api/auth/login', { method: 'POST', body: { email: 'twofa@oldport.ae', password: 'Two-factor-2027' } });
  const { secret, uri } = (await b('/api/me/2fa/begin', { method: 'POST', body: {} })).data;
  assert.match(uri, /^otpauth:\/\/totp\//);
  const step = Math.floor(Date.now() / 30000);
  assert.equal((await b('/api/me/2fa/enable', { method: 'POST', body: { code: '000000' } })).status, 400);
  const en = await b('/api/me/2fa/enable', { method: 'POST', body: { code: totpAt(secret, step) } });
  assert.equal(en.data.recovery_codes.length, 8);
  await b('/api/auth/logout', { method: 'POST', body: {} });
  const step1 = await b('/api/auth/login', { method: 'POST', body: { email: 'twofa@oldport.ae', password: 'Two-factor-2027' } });
  assert.equal(step1.data.totpRequired, true);
  assert.equal((await b('/api/state')).status, 401, 'pending session can\'t use the app');
  assert.equal((await b('/api/auth/totp', { method: 'POST', body: { code: totpAt(secret, step) } })).status, 401, 'same code can\'t be replayed');
  assert.equal((await b('/api/auth/totp', { method: 'POST', body: { code: totpAt(secret, step + 1) } })).status, 200);
  assert.equal((await b('/api/state')).status, 200);
  // recovery code works once
  const c = browser();
  await c('/api/auth/login', { method: 'POST', body: { email: 'twofa@oldport.ae', password: 'Two-factor-2027' } });
  assert.equal((await c('/api/auth/totp', { method: 'POST', body: { code: en.data.recovery_codes[0] } })).status, 200);
  const d = browser();
  await d('/api/auth/login', { method: 'POST', body: { email: 'twofa@oldport.ae', password: 'Two-factor-2027' } });
  assert.equal((await d('/api/auth/totp', { method: 'POST', body: { code: en.data.recovery_codes[0] } })).status, 401);
  // sessions list and revoke others
  const sessions = (await b('/api/me/sessions')).data;
  assert.ok(sessions.length >= 2 && sessions.some((s) => s.current));
  await b('/api/me/sessions/others', { method: 'POST', body: {} });
  assert.equal((await c('/api/state')).status, 401);
  assert.equal((await b('/api/state')).status, 200);
});

test('MCP: auth, handshake, prompts, role-filtered tools, schedule_batch', async () => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /resource_metadata=/);
  const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json();
  assert.equal(init.result.serverInfo.name, 'primetime');
  assert.ok(init.result.capabilities.prompts);
  assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = (await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result.tools;
  for (const n of ['list_accounts', 'get_insights', 'schedule_batch', 'get_caption_context', 'suggest_hashtags', 'campaign_report', 'ai_write']) assert.ok(tools.some((t) => t.name === n), n);
  for (const t of tools) assert.ok('readOnlyHint' in t.annotations && 'destructiveHint' in t.annotations, `${t.name} annotated`);
  const prompts = (await (await rpc({ jsonrpc: '2.0', id: 3, method: 'prompts/list' })).json()).result.prompts;
  assert.ok(prompts.some((p) => p.name === 'captions'));
  const pg = (await (await rpc({ jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'repurpose', arguments: { source: 'My article' } } })).json()).result;
  assert.match(pg.messages[0].content.text, /get_caption_context/);
  const out = JSON.parse((await call('schedule_batch', { posts: [{ text: 'From Claude', platforms: ['mock'], when: 'queue' }, { text: 'x'.repeat(900), platforms: ['mock'] }] })).content[0].text);
  assert.equal(out.ok, 1);
  assert.equal(out.failed, 1);
  const ctx = JSON.parse((await call('get_caption_context', { platforms: ['mock'] })).content[0].text);
  assert.ok(ctx.platforms.mock.max_chars);
  // read-only key can list but not schedule, and doesn't even see write tools
  const ro = auth.createApiKey(owner, { name: 'ro', scope: 'read' }).key;
  const roTools = (await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, ro)).json()).result.tools;
  assert.ok(!roTools.some((t) => t.name === 'schedule_post'));
  const denied = await call('schedule_post', { text: 'x', platforms: ['mock'] }, ro);
  assert.equal(denied.isError, true);
});

test('claude.ai OAuth: register, sign in with email and password, token, refresh', async () => {
  const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const q = { client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', response_type: 'code' };
  const page = await fetch(`${base}/authorize?${new URLSearchParams(q)}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai/);
  const wrong = await fetch(`${base}/authorize`, { method: 'POST', body: new URLSearchParams({ ...q, email: OWNER.email, password: 'nope' }), redirect: 'manual' });
  assert.equal(wrong.status, 200);
  const ok = await fetch(`${base}/authorize`, { method: 'POST', body: new URLSearchParams({ ...q, ...OWNER }), redirect: 'manual' });
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'xyz');
  const tok = await (await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code'), redirect_uri: q.redirect_uri, client_id: reg.client_id, code_verifier: verifier }) })).json();
  assert.ok(tok.access_token && tok.refresh_token);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_accounts', arguments: {} } }, tok.access_token)).status, 200);
  const reuse = await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code'), code_verifier: verifier }) });
  assert.equal(reuse.status, 400);
  const ref = await (await fetch(`${base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token }) })).json();
  assert.ok(ref.access_token);
});

test('uploads: real media accepted, anything else refused; private URLs blocked', async () => {
  const b = browser();
  await b('/api/auth/login', { method: 'POST', body: OWNER });
  const gif = await b('/api/media?filename=pixel.gif', { method: 'POST', body: undefined });
  assert.notEqual(gif.status, 201, 'empty body refused');
  const cookieB = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-primetime': '1' }, body: JSON.stringify(OWNER) });
  const cookie = cookieB.headers.get('set-cookie').split(';')[0];
  const up = (body, name) => fetch(`${base}/api/media?filename=${name}`, { method: 'POST', headers: { cookie, 'x-primetime': '1' }, body });
  assert.equal((await up(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'), 'pixel.gif')).status, 201);
  const html = await up(Buffer.from('<html><script>alert(1)</script></html>'), 'evil.jpg');
  assert.equal(html.status, 415);
  const ssrf = await b('/api/media/url', { method: 'POST', body: { url: 'http://169.254.169.254/latest/meta-data' } });
  assert.match(ssrf.data.error, /private or local/);
});
