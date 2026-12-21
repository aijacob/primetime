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

function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b2] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b2 === 254) || (a === 172 && b2 >= 16 && b2 <= 31) || (a === 192 && b2 === 168) || (a === 100 && b2 >= 64 && b2 <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || (l.startsWith('::ffff:') && privateIp(l.slice(7)));
}

export async function assertPublicUrl(url) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) links can be imported.');
  if (process.env.PRIMETIME_ALLOW_PRIVATE_URLS === '1') return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length || addrs.some(privateIp)) throw new Error(`Refusing to fetch ${u.hostname}: it points to a private or local address.`);
}

/** Local file imports (MCP/CLI) are limited to folders you allow, and never primetime's own data. */
export function allowedImportPath(p) {
  const real = fs.realpathSync(p);
  if (real.startsWith(fs.realpathSync(paths.home))) throw new Error('Files inside primetime\'s data folder can\'t be imported.');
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
  await assertPublicUrl(url);
  const res = await fetch(url, { signal: AbortSignal.timeout(300000), redirect: 'manual' });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) return importUrl(new URL(res.headers.get('location'), url).toString(), filename);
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
export async function resolveMediaRefs(refs = []) {
  const out = [];
  for (const r of refs) {
    if (!r) continue;
    if (typeof r === 'string' && r.startsWith('m_') && getMedia(r)) out.push(getMedia(r));
    else if (typeof r === 'string' && /^https?:\/\//.test(r)) out.push(await importUrl(r));
    else if (typeof r === 'string') out.push(await importPath(r));
    else if (r.id) out.push(getMedia(r.id));
  }
  return out;
}

export function updateMedia(mid, { alt }) { if (alt !== undefined) run('UPDATE media SET alt = ? WHERE id = ?', String(alt).slice(0, 1500), mid); return getMedia(mid); }
export function deleteMedia(mid) {
  const m = getMedia(mid);
  if (!m) return;
  const inUse = get("SELECT COUNT(*) n FROM posts p JOIN targets t ON t.post_id = p.id WHERE p.media_ids LIKE ? AND t.status IN ('queued','scheduled','pending_approval','publishing')", `%${mid}%`).n;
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
