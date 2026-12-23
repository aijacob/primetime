import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const HOME = path.resolve(process.env.PRIMETIME_HOME || path.join(os.homedir(), '.primetime'));

// Minimal .env loader: ~/.primetime/.env first, then ./.env. Real env vars always win.
export function loadEnv() {
  for (const file of [path.join(HOME, '.env'), path.resolve('.env')]) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  }
}
loadEnv();

export const paths = {
  home: HOME,
  db: path.join(HOME, 'primetime.db'),
  key: path.join(HOME, 'secret.key'),
  media: path.join(HOME, 'media'),
  browserProfile: path.join(HOME, 'chrome-profile'),
  backups: path.join(HOME, 'backups'),
  env: path.join(HOME, '.env'),
};

export function ensureHome() {
  for (const p of [paths.home, paths.media]) fs.mkdirSync(p, { recursive: true });
}

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  get port() { return num(process.env.PRIMETIME_PORT, 4100); },
  get host() { return process.env.PRIMETIME_HOST || '127.0.0.1'; },
  // Public HTTPS URL (Cloudflare Tunnel, VPS domain…). Needed for Instagram/Threads media,
  // TikTok redirect URIs and connecting claude.ai. Falls back to localhost.
  get publicUrl() { return (process.env.PRIMETIME_PUBLIC_URL || `http://localhost:${this.port}`).replace(/\/$/, ''); },
  get localUrl() { return `http://localhost:${this.port}`; },
  get defaultTz() { return process.env.PRIMETIME_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; },
  get metaGraphVersion() { return process.env.META_GRAPH_VERSION || 'v27.0'; },
  get linkedinVersion() { return process.env.LINKEDIN_VERSION || '202605'; },
  get xMaxChars() { return num(process.env.X_MAX_CHARS, 280); },
  get anthropicModel() { return process.env.PRIMETIME_AI_MODEL || 'claude-sonnet-5-6'; },
  // Only trust X-Forwarded-For when a reverse proxy you control sits in front.
  // '1' = a reverse proxy you control (Caddy, nginx) sets X-Forwarded-For; 'cloudflare' = Cloudflare sits in front.
  get trustProxy() { const v = process.env.PRIMETIME_TRUST_PROXY; return v === '1' || v === 'cloudflare' ? v : false; },
  get maxUploadMb() { return num(process.env.PRIMETIME_MAX_UPLOAD_MB, 1024); },
  get tickSeconds() { return num(process.env.PRIMETIME_TICK, 20); },
};
