// Accounts, sessions, roles, two-step sign-in, API keys, invites, audit log, and the OAuth
// authorization server used when claude.ai connects.
import { all, get, run, getSetting, setSetting } from './db.js';
import { config } from './config.js';
import {
  hashPassword, verifyPassword, randomToken, sha256, sha256b64url, encrypt, decrypt,
  newTotpSecret, checkTotp,
} from './crypto.js';
import { id, nowIso, htmlEscape, parseJson } from './util.js';

import { ROLES, rank, atLeast } from './roles.js';
export { ROLES, rank, atLeast };

const DUMMY_HASH = hashPassword(randomToken(12)); // equalises timing for unknown emails

// ---------- password policy ----------
const COMMON = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', 'qwerty123', 'iloveyou', 'admin123', 'welcome1', 'letmein123', 'primetime', 'changeme123', 'dubai2026', 'abc12345']);
export function checkPasswordPolicy(pw, email = '') {
  if (typeof pw !== 'string' || pw.length < 10) return 'Use at least 10 characters.';
  if (pw.length > 200) return 'That password is too long.';
  if (COMMON.has(pw.toLowerCase())) return 'That password is too common.';
  const local = String(email).split('@')[0].toLowerCase();
  if (local.length >= 4 && pw.toLowerCase().includes(local)) return 'Don\'t include your email name in the password.';
  if (/^(.)\1+$/.test(pw)) return 'Use something less repetitive.';
  return null;
}
const validEmail = (e) => typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length < 200;

// ---------- users ----------
const pub = (u) => u && ({ id: u.id, email: u.email, name: u.name, role: u.role, totp_enabled: !!u.totp_enabled, disabled: !!u.disabled, created_at: u.created_at, last_login_at: u.last_login_at });
export const publicUser = pub;
export const countUsers = () => get('SELECT COUNT(*) n FROM users').n;
export const getUser = (uid) => get('SELECT * FROM users WHERE id = ?', uid) || null;
export const getUserByEmail = (email) => get('SELECT * FROM users WHERE email = ?', String(email || '').trim()) || null;
export const listUsers = () => all('SELECT * FROM users ORDER BY created_at').map(pub);

export function createUser({ email, name, password, role = 'viewer' }) {
  email = String(email || '').trim().toLowerCase();
  if (!validEmail(email)) throw new Error('Enter a valid email address.');
  if (!ROLES.includes(role)) throw new Error('Unknown role.');
  const bad = checkPasswordPolicy(password, email);
  if (bad) throw new Error(bad);
  if (getUserByEmail(email)) throw new Error('An account with that email already exists.');
  const uid = id('u_');
  run('INSERT INTO users(id, email, name, password_hash, role, created_at, password_changed_at) VALUES(?,?,?,?,?,?,?)',
    uid, email, String(name || email.split('@')[0]).slice(0, 80), hashPassword(password), role, nowIso(), nowIso());
  return getUser(uid);
}

export function updateUser(actor, uid, patch) {
  const u = getUser(uid);
  if (!u) throw new Error('User not found');
  if (u.role === 'owner' && actor.role !== 'owner') throw new Error('Only the owner can change the owner.');
  if (patch.role !== undefined) {
    if (!ROLES.includes(patch.role)) throw new Error('Unknown role.');
    if (patch.role === 'owner' && actor.role !== 'owner') throw new Error('Only the owner can hand over ownership.');
    if (u.role === 'owner' && patch.role !== 'owner' && get("SELECT COUNT(*) n FROM users WHERE role = 'owner' AND disabled = 0").n < 2) throw new Error('Make someone else owner first.');
    run('UPDATE users SET role = ? WHERE id = ?', patch.role, uid);
  }
  if (patch.disabled !== undefined) {
    if (u.id === actor.id) throw new Error('You can\'t disable yourself.');
    if (u.role === 'owner') throw new Error('The owner can\'t be disabled.');
    run('UPDATE users SET disabled = ? WHERE id = ?', patch.disabled ? 1 : 0, uid);
    if (patch.disabled) revokeUserSessions(uid);
  }
  if (patch.name !== undefined) run('UPDATE users SET name = ? WHERE id = ?', String(patch.name).slice(0, 80), uid);
  return pub(getUser(uid));
}

export function deleteUser(actor, uid) {
  const u = getUser(uid);
  if (!u) return;
  if (u.role === 'owner') throw new Error('The owner can\'t be removed.');
  if (u.id === actor.id) throw new Error('You can\'t remove yourself.');
  revokeUserSessions(uid);
  run('UPDATE api_keys SET revoked = 1 WHERE user_id = ?', uid);
  run('DELETE FROM mcp_tokens WHERE user_id = ?', uid);
  run('DELETE FROM users WHERE id = ?', uid);
}

export function changePassword(user, current, next, { keepSessionHash } = {}) {
  if (!verifyPassword(current, user.password_hash)) throw new Error('Current password is wrong.');
  const bad = checkPasswordPolicy(next, user.email);
  if (bad) throw new Error(bad);
  run('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?', hashPassword(next), nowIso(), user.id);
  run('DELETE FROM sessions WHERE user_id = ? AND id_hash IS NOT ?', user.id, keepSessionHash || null);
}

/** Recovery for someone with access to the machine (CLI): set a password and clear 2FA/lockout. */
export function adminResetPassword(email, password, { clear2fa = false } = {}) {
  const u = getUserByEmail(email);
  if (!u) throw new Error(`No user ${email}`);
  const bad = checkPasswordPolicy(password, u.email);
  if (bad) throw new Error(bad);
  run('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL, password_changed_at = ? WHERE id = ?', hashPassword(password), nowIso(), u.id);
  if (clear2fa) run('UPDATE users SET totp_enabled = 0, totp_secret = NULL, recovery_codes = NULL WHERE id = ?', u.id);
  revokeUserSessions(u.id);
  run('DELETE FROM mcp_tokens WHERE user_id = ?', u.id); // whoever had the old password may have connected Claude with it
}

// ---------- rate limiting (per IP, in memory) ----------
const buckets = new Map();
export function rateLimit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n++;
  if (buckets.size > 5000) for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
  return b.n <= max ? null : Math.ceil((b.reset - now) / 1000);
}

// ---------- sessions ----------
const sessionDays = () => Number(getSetting('session_days', 14));
export function cookieFor(token, maxAgeSec) {
  const secure = config.publicUrl.startsWith('https://') ? '; Secure' : '';
  return `pt_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}
export const clearCookie = () => 'pt_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0';

function cookieToken(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)pt_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}
// Forwarded headers are only believed behind a proxy you control (PRIMETIME_TRUST_PROXY=1); otherwise anyone
// could pick their own IP and slip past rate limits. The rightmost X-Forwarded-For entry is the one our proxy added.
export const clientIp = (req) => {
  if (config.trustProxy) {
    const cf = config.trustProxy === 'cloudflare' ? String(req.headers['cf-connecting-ip'] || '').trim() : '';
    if (cf) return cf;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return String(req.socket.remoteAddress || '');
};

export function createSession(user, req, { mfa_ok = true } = {}) {
  const token = randomToken(32);
  const ttl = mfa_ok ? sessionDays() * 864e5 : 5 * 60e3;
  run('INSERT INTO sessions(id_hash, user_id, mfa_ok, created_at, expires_at, last_seen_at, ip, ua) VALUES(?,?,?,?,?,?,?,?)',
    sha256(token), user.id, mfa_ok ? 1 : 0, nowIso(), new Date(Date.now() + ttl).toISOString(), nowIso(), clientIp(req), String(req.headers['user-agent'] || '').slice(0, 200));
  return { token, cookie: cookieFor(token, Math.floor(ttl / 1000)) };
}

export function sessionFromReq(req, { allowPending = false } = {}) {
  const token = cookieToken(req);
  if (!token) return null;
  const s = get('SELECT * FROM sessions WHERE id_hash = ?', sha256(token));
  if (!s || new Date(s.expires_at) < new Date()) return null;
  if (!s.mfa_ok && !allowPending) return null;
  const u = getUser(s.user_id);
  if (!u || u.disabled) return null;
  if (!s.last_seen_at || Date.now() - new Date(s.last_seen_at) > 5 * 60e3) run('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?', nowIso(), s.id_hash);
  return { session: s, user: u };
}

export function listSessions(uid, currentHash) {
  return all('SELECT id_hash, created_at, last_seen_at, ip, ua, expires_at FROM sessions WHERE user_id = ? AND mfa_ok = 1 AND expires_at > ? ORDER BY last_seen_at DESC', uid, nowIso())
    .map((s) => ({ id: s.id_hash.slice(0, 16), current: s.id_hash === currentHash, created_at: s.created_at, last_seen_at: s.last_seen_at, ip: s.ip, ua: s.ua }));
}
export function revokeSession(uid, shortId) { run('DELETE FROM sessions WHERE user_id = ? AND substr(id_hash, 1, 16) = ?', uid, shortId); }
export function revokeUserSessions(uid, exceptHash) { run('DELETE FROM sessions WHERE user_id = ? AND id_hash IS NOT ?', uid, exceptHash || null); }
export function destroySession(req) { const t = cookieToken(req); if (t) run('DELETE FROM sessions WHERE id_hash = ?', sha256(t)); }

// ---------- sign in ----------
/**
 * Step 1: email + password. Returns { user, totpRequired, session } where session is a short-lived
 * pending session when a second step is needed.
 */
export function login(email, password, req) {
  const ip = clientIp(req);
  const wait = rateLimit(`login:${ip}`, Number(process.env.PRIMETIME_LOGIN_LIMIT || 20), 15 * 60e3);
  if (wait) throw Object.assign(new Error(`Too many attempts. Try again in ${Math.ceil(wait / 60)} minutes.`), { status: 429 });
  const u = getUserByEmail(email);
  if (!u) { verifyPassword(String(password), DUMMY_HASH); throw Object.assign(new Error('Email or password is wrong.'), { status: 401 }); }
  if (u.locked_until && new Date(u.locked_until) > new Date()) throw Object.assign(new Error('This account is locked for a few minutes after too many wrong passwords.'), { status: 423 });
  if (!verifyPassword(String(password), u.password_hash)) {
    wrongPassword(u, req);
    throw Object.assign(new Error('Email or password is wrong.'), { status: 401 });
  }
  if (u.disabled) throw Object.assign(new Error('This account is disabled.'), { status: 403 });
  run('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', u.id);
  if (u.totp_enabled) return { user: u, totpRequired: true, session: createSession(u, req, { mfa_ok: false }) };
  run('UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), u.id);
  audit(u.id, 'login', null, req);
  return { user: u, totpRequired: false, session: createSession(u, req) };
}

function wrongPassword(u, req) {
  const n = u.failed_logins + 1;
  run('UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', n, n >= 8 ? new Date(Date.now() + 15 * 60e3).toISOString() : null, u.id);
  audit(u.id, 'login.failed', null, req);
}

/** Step 2: code from the authenticator app (or a recovery code). Upgrades the pending session. */
export function loginTotp(req, code) {
  const ctx = sessionFromReq(req, { allowPending: true });
  if (!ctx || ctx.session.mfa_ok) throw Object.assign(new Error('Start again from the sign-in page.'), { status: 401 });
  const wait = rateLimit(`totp:${ctx.user.id}`, 8, 10 * 60e3);
  if (wait) throw Object.assign(new Error('Too many codes. Wait a few minutes.'), { status: 429 });
  if (!verifySecondFactor(ctx.user, code)) { audit(ctx.user.id, 'login.2fa_failed', null, req); throw Object.assign(new Error('That code didn\'t work.'), { status: 401 }); }
  run('DELETE FROM sessions WHERE id_hash = ?', ctx.session.id_hash);
  run('UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), ctx.user.id);
  audit(ctx.user.id, 'login', '2fa', req);
  return createSession(ctx.user, req);
}

function verifySecondFactor(u, code) {
  const c = String(code || '').trim();
  if (/^\d{6}$/.test(c.replace(/\s/g, ''))) {
    const ctr = checkTotp(decrypt(u.totp_secret), c, u.totp_last);
    if (ctr === null) return false;
    run('UPDATE users SET totp_last = ? WHERE id = ?', ctr, u.id);
    return true;
  }
  const codes = parseJson(u.recovery_codes, []);
  const h = sha256(c.toLowerCase().replace(/[^a-z0-9]/g, ''));
  if (!codes.includes(h)) return false;
  run('UPDATE users SET recovery_codes = ? WHERE id = ?', JSON.stringify(codes.filter((x) => x !== h)), u.id);
  return true;
}

// ---------- two-step setup ----------
export function totpBegin(user) {
  const secret = newTotpSecret();
  run('UPDATE users SET totp_secret = ? WHERE id = ? AND totp_enabled = 0', encrypt(secret), user.id);
  const label = encodeURIComponent(`primetime:${user.email}`);
  return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=primetime&algorithm=SHA1&digits=6&period=30` };
}
export function totpEnable(user, code) {
  const u = getUser(user.id);
  if (u.totp_enabled) throw new Error('Two-step sign-in is already on.');
  if (!u.totp_secret) throw new Error('Start setup first.');
  const ctr = checkTotp(decrypt(u.totp_secret), code);
  if (ctr === null) throw new Error('That code didn\'t match. Check the time on your phone and try the next code.');
  const recovery = Array.from({ length: 8 }, () => randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 8));
  run('UPDATE users SET totp_enabled = 1, totp_last = ?, recovery_codes = ? WHERE id = ?', ctr, JSON.stringify(recovery.map((r) => sha256(r))), u.id);
  return recovery.map((r) => `${r.slice(0, 4)}-${r.slice(4)}`);
}
export function totpDisable(user, password) {
  if (!verifyPassword(password, getUser(user.id).password_hash)) throw new Error('Password is wrong.');
  run('UPDATE users SET totp_enabled = 0, totp_secret = NULL, recovery_codes = NULL WHERE id = ?', user.id);
}

// ---------- invites (sign up) ----------
export function createInvite(actor, { email, role = 'editor', days = 7 }) {
  if (!ROLES.includes(role) || role === 'owner') throw new Error('Invite as admin, editor or viewer.');
  if (rank(role) > rank(actor.role)) throw new Error('You can\'t invite someone above your own role.');
  if (email && !validEmail(email)) throw new Error('Enter a valid email or leave it empty.');
  const code = randomToken(18);
  run('INSERT INTO invites(code_hash, email, role, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?)', sha256(code), email ? email.toLowerCase() : null, role, actor.id, nowIso(), new Date(Date.now() + days * 864e5).toISOString());
  return { code, link: `${config.publicUrl}/#signup?invite=${code}`, role, email: email || null };
}
export function listInvites() {
  return all('SELECT substr(code_hash, 1, 12) id, email, role, created_at, expires_at, used_at FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at DESC', nowIso());
}
export function revokeInvite(shortId) { run('DELETE FROM invites WHERE substr(code_hash, 1, 12) = ? AND used_at IS NULL', shortId); }
export function inviteInfo(code) {
  const inv = get('SELECT * FROM invites WHERE code_hash = ?', sha256(String(code || '')));
  if (!inv || inv.used_at || new Date(inv.expires_at) < new Date()) return null;
  return { email: inv.email, role: inv.role };
}
export function acceptInvite(code, { email, name, password }, req) {
  const wait = rateLimit(`signup:${clientIp(req)}`, 10, 60 * 60e3);
  if (wait) throw Object.assign(new Error('Too many sign-ups from here. Try later.'), { status: 429 });
  const inv = get('SELECT * FROM invites WHERE code_hash = ?', sha256(String(code || '')));
  if (!inv || inv.used_at || new Date(inv.expires_at) < new Date()) throw Object.assign(new Error('This invite link is invalid or has expired. Ask for a new one.'), { status: 400 });
  if (inv.email && inv.email !== String(email).trim().toLowerCase()) throw Object.assign(new Error(`This invite is for ${inv.email}.`), { status: 400 });
  const u = createUser({ email, name, password, role: inv.role });
  run('UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ?', nowIso(), u.id, inv.code_hash);
  audit(u.id, 'signup', `invited as ${inv.role}`, req);
  return u;
}

// ---------- API keys ----------
export function createApiKey(user, { name = 'API key', scope = 'write', days } = {}) {
  if (!['read', 'write'].includes(scope)) throw new Error('scope is read or write');
  if (scope === 'write' && !atLeast(user, 'editor')) scope = 'read';
  const secret = randomToken(24);
  const kid = id('k_');
  const prefix = secret.slice(0, 6);
  const key = `pt_${prefix}_${secret.slice(6)}`;
  run('INSERT INTO api_keys(id, user_id, name, key_hash, prefix, scope, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)', kid, user.id, String(name).slice(0, 60), sha256(key), prefix, scope, nowIso(), days ? new Date(Date.now() + days * 864e5).toISOString() : null);
  return { id: kid, key, scope, name };
}
export function listApiKeys(uid) {
  return all('SELECT id, name, prefix, scope, created_at, last_used_at, expires_at FROM api_keys WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC', uid);
}
export function revokeApiKey(uid, kid) { run('UPDATE api_keys SET revoked = 1 WHERE id = ? AND user_id = ?', kid, uid); }

/** Bearer token (API key or claude.ai OAuth token) → { user, scope } */
export function bearerAuth(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return null;
  const hash = sha256(m[1]);
  const k = get('SELECT * FROM api_keys WHERE key_hash = ? AND revoked = 0', hash);
  if (k) {
    if (k.expires_at && new Date(k.expires_at) < new Date()) return null;
    const u = getUser(k.user_id);
    if (!u || u.disabled) return null;
    if (!k.last_used_at || Date.now() - new Date(k.last_used_at) > 60e3) run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', nowIso(), k.id);
    return { user: u, scope: k.scope, via: 'api_key' };
  }
  const t = get("SELECT * FROM mcp_tokens WHERE token_hash = ? AND kind = 'access'", hash);
  if (t && new Date(t.expires_at) > new Date()) {
    const u = getUser(t.user_id);
    if (!u || u.disabled) return null;
    return { user: u, scope: t.scope || 'write', via: 'oauth' };
  }
  return null;
}

/** Everything a request is allowed to do: { user, scope, via, session } or null. */
export function authContext(req) {
  const s = sessionFromReq(req);
  if (s) return { user: s.user, scope: s.user.role === 'viewer' ? 'read' : 'write', via: 'session', session: s.session };
  return bearerAuth(req);
}

// ---------- audit ----------
export function audit(userId, action, detail, req) {
  run('INSERT INTO audit(at, user_id, action, detail, ip) VALUES(?,?,?,?,?)', nowIso(), userId || null, action, detail ? String(detail).slice(0, 500) : null, req ? clientIp(req) : null);
}
export function listAudit(limit = 200) {
  return all('SELECT a.*, u.email FROM audit a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?', limit);
}

// ---------- OAuth authorization server for claude.ai connectors ----------
export function protectedResourceMetadata() {
  return { resource: `${config.publicUrl}/mcp`, authorization_servers: [config.publicUrl], bearer_methods_supported: ['header'], resource_name: 'primetime' };
}
export function authServerMetadata() {
  const b = config.publicUrl;
  return {
    issuer: b, authorization_endpoint: `${b}/authorize`, token_endpoint: `${b}/token`, registration_endpoint: `${b}/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: ['primetime'],
  };
}

export function registerClient(body, req) {
  const wait = rateLimit(`register:${clientIp(req)}`, 20, 60 * 60e3);
  if (wait) throw Object.assign(new Error('Too many registrations'), { oauth: 'temporarily_unavailable' });
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u) => typeof u === 'string' && u.length < 500 && /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u)) : [];
  if (!uris.length) throw Object.assign(new Error('redirect_uris required'), { oauth: 'invalid_redirect_uri' });
  const client_id = 'mcp_' + randomToken(12);
  run('INSERT INTO mcp_clients(client_id, name, redirect_uris, created_at) VALUES(?,?,?,?)', client_id, String(body.client_name || 'MCP client').slice(0, 80), JSON.stringify(uris), nowIso());
  return { client_id, client_name: body.client_name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', client_id_issued_at: Math.floor(Date.now() / 1000) };
}

function client(client_id) {
  const c = get('SELECT * FROM mcp_clients WHERE client_id = ?', client_id || '');
  return c ? { ...c, redirect_uris: parseJson(c.redirect_uris, []) } : null;
}

export function authorizePage(q, error) {
  const c = client(q.client_id);
  if (!c) return { status: 400, html: authPage('Unknown client', '<p>This connection request is not registered. Start again from Claude.</p>') };
  if (!c.redirect_uris.includes(q.redirect_uri)) return { status: 400, html: authPage('Bad redirect', '<p>Redirect URI mismatch.</p>') };
  if (q.code_challenge_method !== 'S256' || !q.code_challenge) return { status: 400, html: authPage('PKCE required', '<p>Missing PKCE challenge.</p>') };
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource']
    .map((k) => `<input type="hidden" name="${k}" value="${htmlEscape(q[k] || '')}">`).join('');
  return {
    status: 200, formTarget: new URL(q.redirect_uri).origin,
    html: authPage('Connect to primetime', `<p><b>${htmlEscape(c.name)}</b> wants to read your queue and schedule posts on your connected social accounts, with your permissions.</p>
      <form method="post" action="/authorize">${hidden}
      <label>Email<input type="email" name="email" autocomplete="username" value="${htmlEscape(q.email || '')}" required autofocus></label>
      <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
      <label>Two-step code (if you turned it on)<input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="123456"></label>
      ${error ? `<p class="err" role="alert">${htmlEscape(error)}</p>` : ''}
      <button>Allow access</button></form>`),
  };
}

export function authorizeSubmit(form, req) {
  const c = client(form.client_id);
  if (!c || !c.redirect_uris.includes(form.redirect_uri)) return { status: 400, html: authPage('Bad request', '<p>Unknown client.</p>') };
  const wait = rateLimit(`oauth:${clientIp(req)}`, 10, 15 * 60e3);
  if (wait) return authorizePage(form, 'Too many attempts. Try again later.');
  const u = getUserByEmail(form.email);
  if (u?.locked_until && new Date(u.locked_until) > new Date()) return authorizePage(form, 'This account is locked for a few minutes after too many wrong passwords.');
  if (!u || u.disabled || !verifyPassword(String(form.password || ''), u.password_hash)) { if (u) wrongPassword(u, req); else verifyPassword('x', DUMMY_HASH); return authorizePage(form, 'Email or password is wrong.'); }
  if (u.totp_enabled) {
    if (rateLimit(`totp:${u.id}`, 8, 10 * 60e3)) return authorizePage(form, 'Too many codes. Wait a few minutes.');
    if (!verifySecondFactor(u, form.code)) return authorizePage(form, 'Enter the current code from your authenticator app.');
  } else if (needs2faSetup(u)) return authorizePage(form, 'Your workspace requires two-step sign-in for admins. Turn it on in primetime first.');
  const code = randomToken(24);
  run('INSERT INTO mcp_codes(code, client_id, redirect_uri, challenge, expires_at, user_id) VALUES(?,?,?,?,?,?)', sha256(code), c.client_id, form.redirect_uri, form.code_challenge, new Date(Date.now() + 5 * 60e3).toISOString(), u.id);
  audit(u.id, 'oauth.authorize', c.name, req);
  const url = new URL(form.redirect_uri);
  url.searchParams.set('code', code);
  if (form.state) url.searchParams.set('state', form.state);
  return { redirect: url.toString() };
}

function issueTokens(client_id, user_id) {
  const u = getUser(user_id);
  const scope = atLeast(u, 'editor') ? 'write' : 'read';
  const access = 'pta_' + randomToken(32);
  const refresh = 'ptr_' + randomToken(32);
  const now = nowIso();
  run('INSERT INTO mcp_tokens(token_hash, client_id, kind, expires_at, created_at, user_id, scope) VALUES(?,?,?,?,?,?,?)', sha256(access), client_id, 'access', new Date(Date.now() + 864e5).toISOString(), now, user_id, scope);
  run('INSERT INTO mcp_tokens(token_hash, client_id, kind, expires_at, created_at, user_id, scope) VALUES(?,?,?,?,?,?,?)', sha256(refresh), client_id, 'refresh', new Date(Date.now() + 90 * 864e5).toISOString(), now, user_id, scope);
  return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: 'primetime' };
}

export function tokenEndpoint(form) {
  const err = (e, d) => Object.assign(new Error(d || e), { oauth: e });
  if (form.grant_type === 'authorization_code') {
    const row = get('SELECT * FROM mcp_codes WHERE code = ?', sha256(form.code || ''));
    if (!row) throw err('invalid_grant', 'Unknown or used code');
    run('DELETE FROM mcp_codes WHERE code = ?', row.code);
    if (new Date(row.expires_at) < new Date()) throw err('invalid_grant', 'Code expired');
    if (form.client_id && form.client_id !== row.client_id) throw err('invalid_grant', 'Client mismatch');
    if (form.redirect_uri && form.redirect_uri !== row.redirect_uri) throw err('invalid_grant', 'Redirect mismatch');
    if (!form.code_verifier || sha256b64url(form.code_verifier) !== row.challenge) throw err('invalid_grant', 'PKCE verification failed');
    return issueTokens(row.client_id, row.user_id);
  }
  if (form.grant_type === 'refresh_token') {
    const row = get("SELECT * FROM mcp_tokens WHERE token_hash = ? AND kind = 'refresh'", sha256(form.refresh_token || ''));
    if (!row || new Date(row.expires_at) < new Date()) throw err('invalid_grant', 'Refresh token invalid');
    const u = getUser(row.user_id);
    if (!u || u.disabled) throw err('invalid_grant', 'User disabled');
    run('DELETE FROM mcp_tokens WHERE token_hash = ?', row.token_hash);
    return issueTokens(row.client_id, row.user_id);
  }
  throw err('unsupported_grant_type');
}

export function listConnections(uid) {
  return all(`SELECT c.client_id, c.name, MAX(t.created_at) last FROM mcp_tokens t JOIN mcp_clients c ON c.client_id = t.client_id
    WHERE t.user_id = ? AND t.kind = 'refresh' AND t.expires_at > ? GROUP BY c.client_id`, uid, nowIso());
}
export function revokeConnections(uid, client_id) {
  if (client_id) run('DELETE FROM mcp_tokens WHERE user_id = ? AND client_id = ?', uid, client_id);
  else run('DELETE FROM mcp_tokens WHERE user_id = ?', uid);
}

export function authPage(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#EEF0F3;color:#1A1F2B;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
main{background:#fff;max-width:420px;width:100%;padding:28px;border-radius:10px;border:1px solid #D5D9E0}
h1{font-size:22px;margin:0 0 12px}label{display:block;margin:14px 0;font-size:14px;color:#5B6372}input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:10px 12px;font-size:16px;border:1px solid #D5D9E0;border-radius:6px;color:inherit;background:inherit}
button{background:#1A1F2B;color:#fff;border:0;border-radius:6px;padding:11px 18px;font-size:15px;cursor:pointer}.err{color:#B42318}
@media (prefers-color-scheme:dark){body{background:#12151C;color:#E8EAEE}main{background:#1A1E27;border-color:#2E3442}label{color:#A3AAB7}input{border-color:#2E3442}button{background:#E8EAEE;color:#12151C}}</style>
</head><body><main><h1>${htmlEscape(title)}</h1>${inner}</main></body></html>`;
}

/** Daily cleanup of expired sign-ins and old log rows. */
export function prune() {
  const now = nowIso(), ago = (d) => new Date(Date.now() - d * 864e5).toISOString();
  run('DELETE FROM sessions WHERE expires_at < ?', now);
  run('DELETE FROM mcp_tokens WHERE expires_at < ?', now);
  run('DELETE FROM mcp_codes WHERE expires_at < ?', now);
  run('DELETE FROM mcp_clients WHERE created_at < ? AND client_id NOT IN (SELECT client_id FROM mcp_tokens)', ago(2));
  run('DELETE FROM invites WHERE expires_at < ? AND used_at IS NULL', now);
  run('DELETE FROM events WHERE at < ?', ago(120));
  run('DELETE FROM audit WHERE at < ?', ago(400));
}

// ---------- security settings ----------
export const SECURITY_KEYS = ['session_days', 'require_2fa_admins', 'editor_requires_approval'];
export function securitySettings() {
  return { session_days: sessionDays(), require_2fa_admins: getSetting('require_2fa_admins', false), editor_requires_approval: getSetting('editor_requires_approval', true) };
}
export function setSecuritySettings(patch) {
  if ('session_days' in patch) setSetting('session_days', Math.min(90, Math.max(1, Number(patch.session_days) || 14)));
  if ('require_2fa_admins' in patch) setSetting('require_2fa_admins', !!patch.require_2fa_admins);
  if ('editor_requires_approval' in patch) setSetting('editor_requires_approval', !!patch.editor_requires_approval);
}
export function needs2faSetup(user) {
  return getSetting('require_2fa_admins', false) && atLeast(user, 'admin') && !user.totp_enabled;
}
