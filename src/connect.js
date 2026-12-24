// Connecting social accounts: OAuth round-trips and manual token/app-password entry.
import { get, run } from './db.js';
import { config } from './config.js';
import { randomToken, pkcePair } from './crypto.js';
import { nowIso } from './util.js';
import { providers, drivers } from './platforms/index.js';
import { upsertAccount, ensureDefaultProject } from './accounts.js';
import { resumeAfterReconnect } from './service.js';

const save = (project_id, a) => { const acct = upsertAccount(project_id, a); resumeAfterReconnect(acct.id); return acct; };

export const redirectUriFor = (provider) => `${config.publicUrl}/oauth/callback/${provider}`;

export function startConnect(provider, project_id, userId) {
  const p = providers[provider];
  if (!p) throw new Error(`Unknown provider ${provider}. Options: ${Object.keys(providers).join(', ')}`);
  const state = randomToken(16);
  const { verifier, challenge } = pkcePair();
  run('DELETE FROM oauth_states WHERE created_at < ?', new Date(Date.now() - 3600e3).toISOString());
  run('INSERT INTO oauth_states(state, platform, project_id, verifier, created_at, extra) VALUES(?,?,?,?,?,?)', state, provider, project_id || ensureDefaultProject().id, verifier, nowIso(), userId || null);
  return p.oauth.authorize({ redirectUri: redirectUriFor(provider), state, challenge });
}

export async function finishConnect(provider, query, userId) {
  if (query.error) throw new Error(query.error_description || query.error);
  const st = get('SELECT * FROM oauth_states WHERE state = ? AND platform = ?', query.state || '', provider);
  if (!st) throw new Error('This sign-in link expired or was already used. Start the connection again.');
  run('DELETE FROM oauth_states WHERE state = ?', st.state);
  if (st.extra && userId && st.extra !== userId) throw new Error('This sign-in was started by a different primetime user.');
  if (Date.now() - new Date(st.created_at) > 20 * 60e3) throw new Error('Sign-in took too long. Start again.');
  const accounts = await providers[provider].oauth.exchange({ code: query.code, redirectUri: redirectUriFor(provider), verifier: st.verifier });
  return accounts.map((a) => save(st.project_id, a));
}

/** Token paste / app password. fields = { token } or platform-specific fields (Bluesky). */
export async function manualConnect(platform, fields, project_id) {
  const d = drivers[platform];
  if (!d?.manualConnect) throw new Error(`${platform} can't be connected by pasting a token; use the Connect button.`);
  const accounts = await d.manualConnect(fields);
  return accounts.map((a) => save(project_id || ensureDefaultProject().id, a));
}

export function connectCatalog() {
  return Object.entries(drivers).filter(([k]) => k !== 'mock').map(([platform, d]) => {
    const provider = Object.entries(providers).find(([, p]) => p.platforms.includes(platform))?.[0] || null;
    return {
      platform, provider, oauth: !!provider, oauthLabel: provider ? providers[provider].oauth.label : null,
      manual: !!d.manualConnect, manualFields: d.manualFields || (d.manualConnect ? [{ name: 'token', label: 'Access token', secret: true }] : []),
      manualHelp: d.manualTokenHelp || null, redirectUri: provider ? redirectUriFor(provider) : null,
    };
  });
}
