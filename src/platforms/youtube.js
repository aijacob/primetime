import { http, PlatformError } from '../util.js';
import { requireCred } from '../secrets.js';
import { readBytes } from '../media.js';

const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];

export const oauth = {
  label: 'YouTube (Google OAuth)',
  pkce: true,
  authorize({ redirectUri, state, challenge }) {
    const [id] = requireCred('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET');
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.search = new URLSearchParams({ client_id: id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256' });
    return u.toString();
  },
  async exchange({ code, redirectUri, verifier }) {
    const [id, secret] = requireCred('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET');
    const t = (await http('https://oauth2.googleapis.com/token', { method: 'POST', form: { code, client_id: id, client_secret: secret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier } })).data;
    const ch = (await http('https://www.googleapis.com/youtube/v3/channels', { headers: { authorization: `Bearer ${t.access_token}` }, query: { part: 'snippet', mine: 'true' } })).data.items?.[0];
    if (!ch) throw new Error('This Google account has no YouTube channel.');
    return [{ platform: 'youtube', external_id: ch.id, handle: ch.snippet.customUrl || ch.snippet.title, display_name: ch.snippet.title, credentials: { access_token: t.access_token, refresh_token: t.refresh_token }, token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() }];
  },
};

async function refresh(creds) {
  const [id, secret] = requireCred('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET');
  const t = (await http('https://oauth2.googleapis.com/token', { method: 'POST', form: { client_id: id, client_secret: secret, refresh_token: creds.refresh_token, grant_type: 'refresh_token' } })).data;
  return { credentials: { ...creds, access_token: t.access_token }, token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() };
}

async function publish({ creds, body, options, media }) {
  const video = media.find((m) => m.kind === 'video');
  if (!video) throw new PlatformError('YouTube needs a video.');
  const lines = body.split('\n');
  const title = (options.title || lines[0] || video.filename).slice(0, 100);
  const description = options.title ? body : lines.slice(1).join('\n').trim() || body;
  const tags = [...body.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]).slice(0, 15);
  const meta = {
    snippet: { title, description: description.slice(0, 5000), tags, categoryId: String(options.category_id || 22) },
    status: { privacyStatus: options.privacy || 'public', selfDeclaredMadeForKids: !!options.made_for_kids, containsSyntheticMedia: !!options.is_aigc },
  };
  const buf = readBytes(video);
  const init = await http('https://www.googleapis.com/upload/youtube/v3/videos', {
    method: 'POST', query: { uploadType: 'resumable', part: 'snippet,status' }, json: meta,
    headers: { authorization: `Bearer ${creds.access_token}`, 'x-upload-content-length': String(buf.length), 'x-upload-content-type': video.mime },
  });
  const loc = init.headers.get('location');
  const up = (await http(loc, { method: 'PUT', body: buf, headers: { 'content-type': video.mime }, commit: true, timeout: 30 * 60e3 })).data;
  return { externalId: up.id, url: `https://www.youtube.com/${video.height > video.width ? 'shorts/' : 'watch?v='}${up.id}` };
}

async function metrics({ creds, target }) {
  const it = (await http('https://www.googleapis.com/youtube/v3/videos', { headers: { authorization: `Bearer ${creds.access_token}` }, query: { part: 'statistics', id: target.external_id } })).data.items?.[0]?.statistics;
  if (!it) return null;
  return { views: +it.viewCount || 0, likes: +it.likeCount || 0, comments: +it.commentCount || 0, raw: it };
}

const stats = async ({ creds }) => {
  const s = (await http('https://www.googleapis.com/youtube/v3/channels', { headers: { authorization: `Bearer ${creds.access_token}` }, query: { part: 'statistics', mine: 'true' } })).data.items?.[0]?.statistics;
  return s && !s.hiddenSubscriberCount ? Number(s.subscriberCount) : undefined;
};

export default { id: 'youtube', oauth, refresh, publish, metrics, stats };
