// Consistent copies of the database (safe while primetime runs) plus the key that decrypts its tokens.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';
import { getDb } from './db.js';

const NAME = /^primetime-\d{8}-\d{6}$/;
const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((d) => NAME.test(d)).sort().reverse() : []);

export function backupNow({ dir = paths.backups, keep = 14, media = false } = {}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const out = path.join(dir, `primetime-${stamp}`);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.chmodSync(out, 0o700);
  const file = path.join(out, 'primetime.db');
  fs.rmSync(file, { force: true });
  getDb().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  if (fs.existsSync(paths.key)) fs.copyFileSync(paths.key, path.join(out, 'secret.key'));
  if (fs.existsSync(paths.env)) fs.copyFileSync(paths.env, path.join(out, '.env'));
  if (media && fs.existsSync(paths.media)) fs.cpSync(paths.media, path.join(out, 'media'), { recursive: true });
  for (const f of fs.readdirSync(out)) if (f !== 'media') fs.chmodSync(path.join(out, f), 0o600);
  const old = list(dir).slice(Math.max(1, keep));
  for (const d of old) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
  return { path: out, mb: +(fs.statSync(file).size / 1048576).toFixed(1), removed: old.length };
}

export function lastBackup(dir = paths.backups) {
  const d = list(dir)[0];
  if (!d) return null;
  const m = d.match(/(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/);
  return { path: path.join(dir, d), at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`, count: list(dir).length };
}
