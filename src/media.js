import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { paths, config, ensureHome } from './config.js';
import { all, get, run } from './db.js';
import { id, nowIso } from './util.js';
import { randomToken } from './crypto.js';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';

// ---------- safety: only real images/videos, no internal URLs, no reading arbitrary files ----------
export function sniff(buf) {
  const b = buf.subarray(0, 16);
  const s = (o, str) => b.subarray(o, o + str.length).toString('latin1') === str;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (s(0, '\x89PNG')) return 'image/png';
  if (s(0, 'GIF8')) return 'image/gif';
  if (s(0, 'RIFF') && s(8, 'WEBP')) return 'image/webp';
  if (s(4, 'ftyp')) { const brand = b.subarray(8, 12).toString('latin1'); return brand.startsWith('qt') ? 'video/quicktime' : /heic|heix|mif1/.test(brand) ? 'image/heic' : 'video/mp4'; }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return null;
}

const PRIVATE = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['2002::', 16]]) PRIVATE.addSubnet(a, n, 'ipv6');
function privateIp(ip) {
  if (net.isIPv4(ip)) return PRIVATE.check(ip, 'ipv4');
  // IPv4 addresses written as IPv6 (::ffff:127.0.0.1, which URL parsing turns into ::ffff:7f00:1)
  const v4 = ip.toLowerCase().match(/^::ffff:(?:([\d.]+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
  if (v4) { if (v4[1]) return privateIp(v4[1]); const n = parseInt(v4[2], 16) * 65536 + parseInt(v4[3], 16); return privateIp([24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')); }
  return PRIVATE.check(ip, 'ipv6');
}

export async function assertPublicUrl(url) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) links can be imported.');
  if (process.env.PRIMETIME_ALLOW_PRIVATE_URLS === '1') return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length || addrs.some(privateIp)) throw new Error(`Refusing to fetch ${u.hostname}: it points to a private or local address.`);
}

/** fetch for links people paste: public addresses only, checked again on every redirect. */
export async function safeFetch(url, opts = {}, hops = 5) {
  await assertPublicUrl(url);
  const res = await fetch(url, { signal: AbortSignal.timeout(30000), ...opts, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    if (!hops) throw new Error('That link redirects too many times.');
    return safeFetch(new URL(res.headers.get('location'), url).toString(), opts, hops - 1);
  }
  return res;
}
/** Read a text page or feed, capped so a huge or endless response can't fill memory. */
export async function safeText(url, maxBytes = 3e6) {
  const res = await safeFetch(url, { headers: { 'user-agent': 'primetime (+https://github.com/aijacob/primetime)' } });
  if (!res.ok) throw new Error(`Couldn't read ${url} (HTTP ${res.status})`);
  const chunks = []; let n = 0;
  for await (const c of res.body) { chunks.push(c); n += c.length; if (n >= maxBytes) break; }
  return Buffer.concat(chunks).toString('utf8');
}

/** Local file imports (MCP/CLI) are limited to folders you allow, and never primetime's own data. */
export function allowedImportPath(p) {
  const real = fs.realpathSync(p);
  if ((real + path.sep).startsWith(fs.realpathSync(paths.home) + path.sep)) throw new Error('Files inside primetime\'s data folder can\'t be imported.');
  const roots = (process.env.PRIMETIME_IMPORT_DIRS || os.homedir()).split(path.delimiter).filter(Boolean).map((r) => { try { return fs.realpathSync(r); } catch { return null; } }).filter(Boolean);
  if (!roots.some((r) => real === r || real.startsWith(r + path.sep))) throw new Error(`Only files under ${roots.join(', ')} can be imported (set PRIMETIME_IMPORT_DIRS to change).`);
  return real;
}

const EXT_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.webm': 'video/webm',
};
export const mimeFromName = (name) => EXT_MIME[path.extname(name || '').toLowerCase()] || 'application/octet-stream';
export const kindOf = (mime) => (mime?.startsWith('image/') ? 'image' : mime?.startsWith('video/') ? 'video' : 'other');

function safeName(name) {
  return (path.basename(name || 'file').replace(/[^\w.\- ]+/g, '_').slice(-120)) || 'file';
}

function which(bin) {
  return new Promise((res) => execFile(bin, ['-version'], (err) => res(!err)));
}
let ffmpegOk, ffprobeOk;
export async function hasFfmpeg() { return (ffmpegOk ??= await which('ffmpeg')); }
export async function hasFfprobe() { return (ffprobeOk ??= await which('ffprobe')); }

function run2(bin, args) {
  return new Promise((res, rej) => execFile(bin, args, { maxBuffer: 1 << 24 }, (e, out, err) => (e ? rej(new Error(err || e.message)) : res(out))));
}

async function probe(file) {
  if (!(await hasFfprobe())) return {};
  try {
    const out = JSON.parse(await run2('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]));
    const v = out.streams?.find((s) => s.codec_type === 'video');
    return { width: v?.width, height: v?.height, duration: out.format?.duration ? Number(out.format.duration) : undefined };
  } catch { return {}; }
}

async function register(mid, file, filename, mime, source_url) {
  const st = fs.statSync(file);
  const head = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r'); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd);
  const real = sniff(head);
  if (!real || st.size === 0) { fs.rmSync(file, { force: true }); throw Object.assign(new Error(`${filename} isn't an image or video primetime can post (JPEG, PNG, GIF, WebP, MP4, MOV, WebM).`), { status: 415 }); }
  if (st.size > config.maxUploadMb * 1024 * 1024) { fs.rmSync(file, { force: true }); throw Object.assign(new Error(`${filename} is larger than ${config.maxUploadMb} MB.`), { status: 413 }); }
  mime = real;
  const meta = await probe(file);
  const row = {
    id: mid, filename, path: file, mime, bytes: st.size, kind: kindOf(mime), source_url: source_url || null,
    width: meta.width ?? null, height: meta.height ?? null, duration: meta.duration ?? null,
    public_token: randomToken(12), created_at: nowIso(),
  };
  run(`INSERT INTO media(id, filename, path, mime, bytes, kind, source_url, width, height, duration, public_token, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, row.id, row.filename, row.path, row.mime, row.bytes, row.kind, row.source_url,
  row.width, row.height, kindOf(mime) === 'video' ? row.duration : null, row.public_token, row.created_at);
  return getMedia(row.id);
}

function newFile(filename) {
  ensureHome();
  const mid = id('m_');
  return { mid, file: path.join(paths.media, `${mid}-${safeName(filename)}`) };
}

export async function saveStream(stream, filename, mime) {
  filename = safeName(filename);
  const { mid, file } = newFile(filename);
  const limit = config.maxUploadMb * 1024 * 1024;
  let n = 0;
  const guard = new Transform({ transform(chunk, _e, cb) { n += chunk.length; cb(n > limit ? Object.assign(new Error(`File is larger than ${config.maxUploadMb} MB.`), { status: 413 }) : null, chunk); } });
  try { await pipeline(stream, guard, fs.createWriteStream(file)); }
  catch (e) { fs.rmSync(file, { force: true }); throw e; }
  return register(mid, file, filename, mime && mime !== 'application/octet-stream' ? mime : mimeFromName(filename));
}

export async function saveBuffer(buffer, filename, mime) {
  return saveStream(Readable.from(buffer), filename, mime);
}

export async function importUrl(url, filename) {
  const res = await safeFetch(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`Could not download ${url}: HTTP ${res.status}`);
  const name = filename || decodeURIComponent(new URL(url).pathname.split('/').pop() || 'download');
  let mime = (res.headers.get('content-type') || '').split(';')[0];
  if (!mime || mime === 'application/octet-stream') mime = mimeFromName(name);
  const ext = Object.entries(EXT_MIME).find(([, m]) => m === mime)?.[0] || '';
  const m = await saveStream(Readable.fromWeb(res.body), path.extname(name) ? name : name + ext, mime);
  run('UPDATE media SET source_url = ? WHERE id = ?', url, m.id);
  return getMedia(m.id);
}

export async function importPath(p) {
  if (!fs.existsSync(p)) throw new Error(`File not found: ${p}`);
  const real = allowedImportPath(p);
  return saveStream(fs.createReadStream(real), path.basename(real), mimeFromName(real));
}

/** Accepts media ids, http(s) URLs or local paths and returns media rows. */
export async function resolveMediaRefs(refs = [], { local = true } = {}) {
  const out = [];
  for (const r of refs) {
    if (!r) continue;
    if (typeof r === 'string' && r.startsWith('m_') && getMedia(r)) out.push(getMedia(r));
    else if (typeof r === 'string' && /^https?:\/\//.test(r)) out.push(await importUrl(r));
    else if (typeof r === 'string' && r.startsWith('m_') && !/[\\/.]/.test(r)) throw new Error(`No file in the library with id ${r}.`);
    else if (typeof r === 'string') {
      if (!local) throw Object.assign(new Error('Only admins can import files from the computer primetime runs on. Upload the file instead.'), { status: 403 });
      out.push(await importPath(r));
    }
    else if (r.id) out.push(getMedia(r.id));
  }
  return out;
}

export function updateMedia(mid, { alt }) { if (alt !== undefined) run('UPDATE media SET alt = ? WHERE id = ?', String(alt).slice(0, 1500), mid); return getMedia(mid); }
export function deleteMedia(mid) {
  const m = getMedia(mid);
  if (!m) return;
  const inUse = get("SELECT COUNT(*) n FROM posts p JOIN targets t ON t.post_id = p.id WHERE p.media_ids LIKE ? AND t.status IN ('queued','scheduled','pending_approval','publishing','failed','needs_attention')", `%${mid}%`).n
    || get('SELECT COUNT(*) n FROM drafts WHERE data LIKE ?', `%${mid}%`).n;
  if (inUse) throw new Error('This file is used by a post that hasn\'t gone out yet.');
  fs.rmSync(m.path, { force: true });
  run('DELETE FROM media WHERE id = ?', mid);
}

export function getMedia(mid) { return get('SELECT * FROM media WHERE id = ?', mid) || null; }
export function getMediaMany(ids) { return (ids || []).map(getMedia).filter(Boolean); }
export function listMedia(limit = 100) { return all('SELECT * FROM media ORDER BY created_at DESC LIMIT ?', limit); }

export function publicUrl(m) {
  return `${config.publicUrl}/m/${m.id}/${m.public_token}/${encodeURIComponent(m.filename)}`;
}

/** Where a platform can download this file: our own copy when we're public (it can't change or vanish), else where it came from. */
export function hostedUrl(m) {
  if (!/\/\/(localhost|127\.0\.0\.1)/.test(config.publicUrl)) return publicUrl(m);
  return m.source_url && /^https?:/.test(m.source_url) ? m.source_url : null;
}

export const readBytes = (m) => fs.readFileSync(m.path);

/** Instagram's API only takes JPEG for feed images. Convert with ffmpeg when needed (cached). */
export async function ensureJpeg(m) {
  if (m.mime === 'image/jpeg') return m;
  const cached = get("SELECT * FROM media WHERE source_url = ? AND mime = 'image/jpeg'", `derived:${m.id}`);
  if (cached) return cached;
  if (!(await hasFfmpeg())) throw new Error(`${m.filename} is ${m.mime}; Instagram needs JPEG. Install ffmpeg (winget install ffmpeg) so primetime can convert it, or upload a .jpg.`);
  const name = m.filename.replace(/\.\w+$/, '') + '.jpg';
  const { mid, file } = newFile(name);
  await run2('ffmpeg', ['-y', '-v', 'error', '-i', m.path, '-q:v', '2', file]);
  const row = await register(mid, file, name, 'image/jpeg', `derived:${m.id}`);
  return row;
}
