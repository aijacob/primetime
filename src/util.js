import crypto from 'node:crypto';
import { VERSION } from './config.js';

export const nowIso = () => new Date().toISOString();
// PRIMETIME_FAST shortens polling waits in tests.
export const sleep = (ms) => new Promise((r) => setTimeout(r, process.env.PRIMETIME_FAST ? Math.min(ms, 5) : ms));
export const id = (prefix = '') => prefix + crypto.randomBytes(9).toString('base64url');
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function parseJson(s, fallback = null) {
  if (s == null || s === '') return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

export function median(xs) {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const mu = xs.reduce((s, x) => s + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - mu) ** 2, 0) / (xs.length - 1));
}

// Error type every platform driver throws so the scheduler can decide what to do.
// retryable: safe to try again later (network blip before anything was sent, 429, 5xx on a read)
// ambiguous: the create call may have gone through; never retry automatically (no double posts)
// auth: token is dead, account needs reconnecting
export class PlatformError extends Error {
  constructor(message, { status, retryable = false, ambiguous = false, auth = false, attention = false, body, retryAfter } = {}) {
    super(message);
    this.name = 'PlatformError';
    this.status = status;
    this.retryable = retryable;
    this.ambiguous = ambiguous;
    this.auth = auth;
    this.attention = attention; // needs a human, but nothing went out
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

/** Some platforms put the secret in the URL path (Telegram bots, Discord webhooks). Keep those out of errors and logs. */
export const redact = (s) => String(s)
  .replace(/\/bot\d+:[\w-]+/g, '/bot***')
  .replace(/(\/api\/webhooks\/\d+\/)[\w-]+/g, '$1***')
  .replace(/((?:access_token|client_secret|refresh_token|fb_exchange_token)=)[^&\s"]+/g, '$1***');

/**
 * Post a multi-part thread. Each part is saved as soon as it is live, so a retry carries on from the
 * part that failed instead of posting the first ones again. send(part, previousResult, index) → result.
 */
export async function postChain(parts, progress, send) {
  const done = [...(progress?.done || [])];
  for (let i = done.length; i < parts.length; i++) {
    done.push(await send(parts[i], done[i - 1] || null, i));
    progress?.save(done);
  }
  return done;
}

export const splitThread = (body) => String(body || '').split(/\r?\n-{3,}[ \t]*\r?\n/).map((s) => s.trim());

function truncate(s, n = 600) {
  s = typeof s === 'string' ? s : JSON.stringify(s);
  return s && s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * fetch wrapper that returns parsed JSON (or text) and throws PlatformError with a sane classification.
 * Pass commit:true for the request that actually creates a post: any failure without a clear
 * rejection from the platform is then marked ambiguous instead of retryable.
 */
export async function http(url, { method = 'GET', headers = {}, json, form, body, query, commit = false, raw = false, timeout = 120000 } = {}) {
  if (query) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    url = u.toString();
  }
  const h = { 'user-agent': `primetime/${VERSION} (+https://github.com/aijacob/primetime)`, ...headers };
  let payload = body;
  if (json !== undefined) { payload = JSON.stringify(json); h['content-type'] ??= 'application/json'; }
  if (form !== undefined) {
    payload = new URLSearchParams(Object.entries(form).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
    h['content-type'] ??= 'application/x-www-form-urlencoded';
  }
  let res;
  try {
    res = await fetch(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeout), duplex: payload && typeof payload.pipe === 'function' ? 'half' : undefined });
  } catch (e) {
    throw new PlatformError(redact(`Network error calling ${new URL(url).host}: ${e.message}`), { retryable: !commit, ambiguous: commit });
  }
  const text = raw ? null : await res.text();
  const data = raw ? null : parseJson(text, text);
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('retry-after')) || undefined;
    const msg = redact(`${method} ${new URL(url).host}${new URL(url).pathname} → ${res.status}: ${truncate(data)}`);
    const bodyStr = typeof data === 'string' ? data : JSON.stringify(data ?? '');
    // 401 everywhere; Meta signals dead tokens with error code 190 on a 400
    const auth = res.status === 401 || /"code":\s*190\b|invalid_token|token.{0,20}expired|access_token_invalid/i.test(bodyStr);
    // 429 means the platform refused the request, so nothing was posted: always safe to try again later.
    throw new PlatformError(msg, {
      status: res.status, body: data, retryAfter, auth,
      retryable: res.status === 429 || (res.status >= 500 && !commit),
      ambiguous: commit && res.status >= 500,
    });
  }
  return raw ? res : { data, headers: res.headers, status: res.status };
}

export function log(level, ...args) {
  const ts = new Date().toISOString().slice(11, 19);
  const fn = level === 'error' ? console.error : console.log;
  if (level === 'debug' && !process.env.PRIMETIME_DEBUG) return;
  fn(`[${ts}] ${level.padEnd(5)}`, ...args);
}

export function csvParse(text) {
  text = String(text).replace(/^\ufeff/, ''); // Excel writes a byte-order mark
  const headLine = text.slice(0, text.search(/[\r\n]|$/));
  const sep = [',', ';', '\t'].map((c) => [c, headLine.split(c).length]).sort((a, b) => b[1] - a[1])[0][0]; // and ";" in many regions
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export function htmlEscape(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
