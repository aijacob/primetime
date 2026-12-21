import crypto from 'node:crypto';
import fs from 'node:fs';
import { paths, ensureHome } from './config.js';

let KEY;
function key() {
  if (KEY) return KEY;
  if (process.env.PRIMETIME_SECRET) {
    KEY = crypto.createHash('sha256').update(process.env.PRIMETIME_SECRET).digest();
    return KEY;
  }
  ensureHome();
  if (!fs.existsSync(paths.key)) fs.writeFileSync(paths.key, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  KEY = Buffer.from(fs.readFileSync(paths.key, 'utf8').trim(), 'base64');
  return KEY;
}

// AES-256-GCM. Tokens and app secrets never sit in the database in plain text.
export function encrypt(value) {
  if (value == null) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt(blob) {
  if (!blob) return null;
  if (!blob.startsWith('v1:')) throw new Error('Unknown secret format');
  const buf = Buffer.from(blob.slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const sha256b64url = (s) => crypto.createHash('sha256').update(s).digest('base64url');

// scrypt with explicit cost parameters stored next to the hash, so they can be raised later.
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, SCRYPT);
  return `scrypt2:${SCRYPT.N}:${salt.toString('base64')}:${h.toString('base64')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || typeof pw !== 'string') return false;
  const parts = stored.split(':');
  let got, want;
  if (parts[0] === 'scrypt2') {
    const [, N, s, h] = parts;
    got = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 32, { ...SCRYPT, N: Number(N) });
    want = Buffer.from(h, 'base64');
  } else {
    const [, s, h] = parts;
    got = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 32);
    want = Buffer.from(h, 'base64');
  }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ---------- TOTP (RFC 6238), for two-step sign-in ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export function totpAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1e6).toString().padStart(6, '0');
  return code;
}

/** Returns the matched time step (to block replays), or null. Allows one step of clock drift. */
export function checkTotp(secret, code, lastCounter = -1, now = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const step = Math.floor(now / 30000);
  for (const d of [0, -1, 1]) {
    const ctr = step + d;
    if (ctr <= lastCounter) continue;
    const want = totpAt(secret, ctr);
    if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c))) return ctr;
  }
  return null;
}

export function sign(value) {
  const mac = crypto.createHmac('sha256', key()).update(value).digest('base64url');
  return `${value}.${mac}`;
}

export function unsign(signed) {
  if (!signed) return null;
  const i = signed.lastIndexOf('.');
  if (i < 0) return null;
  const value = signed.slice(0, i);
  const expect = sign(value);
  if (expect.length !== signed.length) return null;
  return crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(signed)) ? value : null;
}

export function pkcePair() {
  const verifier = randomToken(48);
  return { verifier, challenge: sha256b64url(verifier) };
}
