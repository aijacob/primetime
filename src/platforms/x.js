import { http, PlatformError, sleep, postChain, splitThread } from '../util.js';
import { appCred, requireCred } from '../secrets.js';
import { readBytes } from '../media.js';

const API = 'https://api.x.com/2';
const SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'];

function tokenHeaders() {
  const [id] = requireCred('X_CLIENT_ID');
  const secret = appCred('X_CLIENT_SECRET');
  return secret ? { authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64') } : {};
}

function tokenToCreds(t) {
  return { credentials: { access_token: t.access_token, refresh_token: t.refresh_token }, token_expires_at: new Date(Date.now() + (t.expires_in || 7200) * 1000).toISOString() };
}

export const oauth = {
  label: 'X (OAuth 2.0 with PKCE)',
  pkce: true,
  authorize({ redirectUri, state, challenge }) {
    const [id] = requireCred('X_CLIENT_ID');
    const u = new URL('https://x.com/i/oauth2/authorize');
    u.search = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: redirectUri, scope: SCOPES.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256' });
    return u.toString();
  },
  async exchange({ code, redirectUri, verifier }) {
    const [id] = requireCred('X_CLIENT_ID');
    const t = (await http(`${API}/oauth2/token`, { method: 'POST', headers: tokenHeaders(), form: { code, grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: verifier, client_id: id } })).data;
    const me = (await http(`${API}/users/me`, { headers: { authorization: `Bearer ${t.access_token}` } })).data.data;
    return [{ platform: 'x', external_id: me.id, handle: me.username, display_name: me.name, ...tokenToCreds(t) }];
  },
};

async function refresh(creds) {
  if (!creds.refresh_token) return null;
  const [id] = requireCred('X_CLIENT_ID');
  const t = (await http(`${API}/oauth2/token`, { method: 'POST', headers: tokenHeaders(), form: { grant_type: 'refresh_token', refresh_token: creds.refresh_token, client_id: id } })).data;
  return tokenToCreds(t);
}

async function upload(token, m) {
  const auth = { authorization: `Bearer ${token}` };
  const buf = readBytes(m);
  const category = m.kind === 'video' ? 'tweet_video' : m.mime === 'image/gif' ? 'tweet_gif' : 'tweet_image';
  const init = (await http(`${API}/media/upload/initialize`, { method: 'POST', headers: auth, json: { media_type: m.mime, total_bytes: buf.length, media_category: category } })).data.data;
  const mediaId = init.id;
  const CHUNK = 4 * 1024 * 1024;
  for (let i = 0, seg = 0; i < buf.length; i += CHUNK, seg++) {
    const fd = new FormData();
    fd.set('segment_index', String(seg));
    fd.set('media', new Blob([buf.subarray(i, i + CHUNK)], { type: 'application/octet-stream' }), 'chunk');
    await http(`${API}/media/upload/${mediaId}/append`, { method: 'POST', headers: auth, body: fd, timeout: 5 * 60e3 });
  }
  let info = (await http(`${API}/media/upload/${mediaId}/finalize`, { method: 'POST', headers: auth })).data.data?.processing_info;
  for (let n = 0; info && info.state !== 'succeeded' && n < 120; n++) {
    if (info.state === 'failed') throw new PlatformError(`X could not process ${m.filename}: ${info.error?.message || 'failed'}`);
    await sleep((info.check_after_secs || 3) * 1000);
    info = (await http(`${API}/media/upload`, { headers: auth, query: { command: 'STATUS', media_id: mediaId } })).data.data?.processing_info;
  }
  if (m.alt) {
    try { await http(`${API}/media/metadata`, { method: 'POST', headers: auth, json: { id: mediaId, metadata: { alt_text: { text: m.alt.slice(0, 1000) } } } }); } catch { /* optional */ }
  }
  return mediaId;
}

async function publish({ account, creds, body, media, progress }) {
  const token = creds.access_token;
  const auth = { authorization: `Bearer ${token}` };
  const ids = [];
  if (!progress?.done?.length) for (const m of media) ids.push(await upload(token, m));
  const parts = splitThread(body).filter(Boolean);
  if (!parts.length) parts.push('');
  const [first] = await postChain(parts, progress, async (text, prev, i) => {
    const payload = { text };
    if (i === 0 && ids.length) payload.media = { media_ids: ids };
    if (prev) payload.reply = { in_reply_to_tweet_id: prev };
    return (await http(`${API}/tweets`, { method: 'POST', headers: auth, json: payload, commit: true })).data.data.id;
  });
  return { externalId: first, url: `https://x.com/${account.handle}/status/${first}` };
}

async function metrics({ creds, target }) {
  const { data } = await http(`${API}/tweets/${target.external_id}`, { headers: { authorization: `Bearer ${creds.access_token}` }, query: { 'tweet.fields': 'public_metrics' } });
  const p = data.data?.public_metrics || {};
  return { views: p.impression_count, likes: p.like_count, comments: p.reply_count, shares: (p.retweet_count || 0) + (p.quote_count || 0), saves: p.bookmark_count, raw: p };
}

async function stats({ creds }) {
  const { data } = await http(`${API}/users/me`, { headers: { authorization: `Bearer ${creds.access_token}` }, query: { 'user.fields': 'public_metrics' } });
  return data.data?.public_metrics?.followers_count;
}

// X bills every read, so numbers are collected twice per post and followers once a week.
export default { id: 'x', oauth, refresh, publish, metrics, stats, statsEveryDays: 7, metricCheckpoints: [24, 168] };
