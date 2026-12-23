import { http, PlatformError, sleep, postChain, splitThread } from '../util.js';
import { requireCred } from '../secrets.js';
import { hostedUrl } from '../media.js';

const T = 'https://graph.threads.net/v1.0';
const SCOPES = ['threads_basic', 'threads_content_publish', 'threads_manage_insights', 'threads_manage_replies'];

async function profile(token) {
  return (await http(`${T}/me`, { query: { fields: 'id,username,name', access_token: token } })).data;
}

export const oauth = {
  label: 'Threads (Meta)',
  authorize({ redirectUri, state }) {
    const [appId] = requireCred('THREADS_APP_ID', 'THREADS_APP_SECRET');
    const u = new URL('https://threads.net/oauth/authorize');
    u.search = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, scope: SCOPES.join(','), response_type: 'code', state });
    return u.toString();
  },
  async exchange({ code, redirectUri }) {
    const [appId, secret] = requireCred('THREADS_APP_ID', 'THREADS_APP_SECRET');
    const short = (await http('https://graph.threads.net/oauth/access_token', { method: 'POST', form: { client_id: appId, client_secret: secret, grant_type: 'authorization_code', redirect_uri: redirectUri, code } })).data;
    const long = (await http('https://graph.threads.net/access_token', { query: { grant_type: 'th_exchange_token', client_secret: secret, access_token: short.access_token } })).data;
    const me = await profile(long.access_token);
    return [{ platform: 'threads', external_id: me.id, handle: me.username, display_name: me.name || me.username, credentials: { access_token: long.access_token }, token_expires_at: new Date(Date.now() + (long.expires_in || 5184000) * 1000).toISOString() }];
  },
};

// Long-lived Threads tokens last 60 days and can be refreshed once they're a day old.
async function refresh(creds) {
  const { data } = await http('https://graph.threads.net/refresh_access_token', { query: { grant_type: 'th_refresh_token', access_token: creds.access_token } });
  return { credentials: { ...creds, access_token: data.access_token }, token_expires_at: new Date(Date.now() + data.expires_in * 1000).toISOString() };
}

function mediaUrl(m) {
  const u = hostedUrl(m);
  if (!u) throw new PlatformError('Threads downloads media from a public URL. Set PRIMETIME_PUBLIC_URL (docs/public-url.md).');
  return u;
}

async function create(uid, token, params) {
  return (await http(`${T}/${uid}/threads`, { method: 'POST', form: { ...params, access_token: token } })).data.id;
}

async function wait(id, token) {
  for (let i = 0; i < 120; i++) {
    const { data } = await http(`${T}/${id}`, { query: { fields: 'status,error_message', access_token: token } });
    if (data.status === 'FINISHED') return;
    if (data.status === 'ERROR' || data.status === 'EXPIRED') throw new PlatformError(`Threads rejected the media: ${data.error_message || data.status}`);
    await sleep(5000);
  }
  throw new PlatformError('Threads media still processing after 10 minutes', { retryable: true });
}

async function publishOne(uid, token, text, media, replyTo, extra = {}) {
  const base = { ...(replyTo ? { reply_to_id: replyTo } : {}), ...extra };
  let id;
  if (!media.length) id = await create(uid, token, { ...base, media_type: 'TEXT', text });
  else if (media.length === 1) {
    const m = media[0];
    id = await create(uid, token, { ...base, media_type: m.kind === 'video' ? 'VIDEO' : 'IMAGE', [m.kind === 'video' ? 'video_url' : 'image_url']: mediaUrl(m), text });
  } else {
    const kids = [];
    for (const m of media) kids.push(await create(uid, token, { media_type: m.kind === 'video' ? 'VIDEO' : 'IMAGE', [m.kind === 'video' ? 'video_url' : 'image_url']: mediaUrl(m), is_carousel_item: 'true' }));
    for (const k of kids) await wait(k, token);
    id = await create(uid, token, { ...base, media_type: 'CAROUSEL', children: kids.join(','), text });
  }
  await wait(id, token);
  return (await http(`${T}/${uid}/threads_publish`, { method: 'POST', form: { creation_id: id, access_token: token }, commit: true })).data.id;
}

async function publish({ account, creds, body, media, options = {}, progress }) {
  const token = creds.access_token;
  const extra = {};
  if (options.link && !media.length) extra.link_attachment = options.link;
  if (options.topic_tag) extra.topic_tag = String(options.topic_tag).replace(/[.&#]/g, '');
  // "---" on its own line splits a post into a chained thread
  const parts = splitThread(body).filter(Boolean);
  if (!parts.length) parts.push('');
  const [first] = await postChain(parts, progress, (text, prev, i) => publishOne(account.external_id, token, text, i ? [] : media, prev, i ? {} : extra));
  let url = null;
  try { url = (await http(`${T}/${first}`, { query: { fields: 'permalink', access_token: token } })).data.permalink; } catch { /* ignore */ }
  return { externalId: first, url };
}

async function metrics({ creds, target }) {
  const { data } = await http(`${T}/${target.external_id}/insights`, { query: { metric: 'views,likes,replies,reposts,quotes,shares', access_token: creds.access_token } });
  const v = Object.fromEntries((data.data || []).map((d) => [d.name, d.values?.[0]?.value ?? d.total_value?.value]));
  return { views: v.views, likes: v.likes, comments: v.replies, shares: (v.reposts || 0) + (v.quotes || 0) + (v.shares || 0), raw: v };
}

async function stats({ account, creds }) {
  const { data } = await http(`${T}/${account.external_id}/threads_insights`, { query: { metric: 'followers_count', access_token: creds.access_token } });
  return data.data?.[0]?.total_value?.value;
}

export default {
  id: 'threads', oauth, refresh, publish, metrics, stats,
  manualTokenHelp: 'Paste a long-lived Threads access token (Threads API → User Token Generator in your Meta app).',
  async manualConnect({ token }) {
    const me = await profile(token);
    return [{ platform: 'threads', external_id: me.id, handle: me.username, display_name: me.name || me.username, credentials: { access_token: token }, token_expires_at: new Date(Date.now() + 55 * 864e5).toISOString() }];
  },
};
