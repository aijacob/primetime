import { getSetting, setSetting } from './db.js';
import { encrypt, decrypt } from './crypto.js';

// Platform app credentials (client ids/secrets). Env vars win; otherwise saved (encrypted) from the dashboard.
export const APP_CRED_KEYS = [
  'META_APP_ID', 'META_APP_SECRET', 'THREADS_APP_ID', 'THREADS_APP_SECRET',
  'X_CLIENT_ID', 'X_CLIENT_SECRET', 'LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET',
  'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  'PINTEREST_APP_ID', 'PINTEREST_APP_SECRET', 'REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USERNAME',
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN',
];

function stored() {
  const blob = getSetting('app_creds');
  try { return blob ? decrypt(blob) : {}; } catch { return {}; }
}

export function appCred(name) {
  return process.env[name] || stored()[name] || '';
}

export function setAppCreds(values) {
  const cur = stored();
  for (const [k, v] of Object.entries(values)) {
    if (!APP_CRED_KEYS.includes(k)) continue;
    if (v === null || v === '') delete cur[k];
    else if (typeof v === 'string' && !/^•+$/.test(v)) cur[k] = v.trim();
  }
  setSetting('app_creds', encrypt(cur));
}

/** For the settings screen: which keys are set, and from where. Values never leave the server. */
export function appCredStatus() {
  const s = stored();
  return Object.fromEntries(APP_CRED_KEYS.map((k) => [k, process.env[k] ? 'env' : s[k] ? 'saved' : '']));
}

export function requireCred(...names) {
  const missing = names.filter((n) => !appCred(n));
  if (missing.length) throw new Error(`Missing app credentials: ${missing.join(', ')}. Add them in Settings → Platform apps or in ~/.primetime/.env (see docs/platforms.md).`);
  return names.map(appCred);
}
