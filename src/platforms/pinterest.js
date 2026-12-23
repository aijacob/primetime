// Pinterest API v5. Trial-access apps can only post for the app owner; set PINTEREST_SANDBOX=1 to use
// api-sandbox.pinterest.com while your app is in trial.
import { http, PlatformError, sleep } from '../util.js';
import { requireCred } from '../secrets.js';
import { readBytes, hostedUrl } from '../media.js';

const API = () => (process.env.PINTEREST_SANDBOX === '1' ? 'https://api-sandbox.pinterest.com/v5' : 'https://api.pinterest.com/v5');
const SCOPES = ['user_accounts:read', 'boards:read', 'boards:write', 'pins:read', 'pins:write'];
const H = (t) => ({ authorization: `Bearer ${t}` });
const basic = () => { const [id, secret] = requireCred('PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'); return 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'); };

async function accountsFor(t) {
  const me = (await http(`${API()}/user_account`, { headers: H(t.access_token) })).data;
  let boards = [];
  try { boards = ((await http(`${API()}/boards`, { headers: H(t.access_token), query: { page_size: 100 } })).data.items || []).map((b) => ({ id: b.id, name: b.name })); } catch { /* no boards scope */ }
  return [{
    platform: 'pinterest', external_id: me.username, handle: me.username, display_name: me.business_name || me.username,
    credentials: { access_token: t.access_token, refresh_token: t.refresh_token },
    token_expires_at: new Date(Date.now() + (t.expires_in || 2592000) * 1000).toISOString(),
    meta: { boards, board_id: boards[0]?.id || null },
  }];
}

export const oauth = {
  label: 'Pinterest (API v5)',
  authorize({ redirectUri, state }) {
    const [id] = requireCred('PINTEREST_APP_ID', 'PINTEREST_APP_SECRET');
    const u = new URL('https://www.pinterest.com/oauth/');
    u.search = new URLSearchParams({ client_id: id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(','), state });
    return u.toString();
  },
  async exchange({ code, redirectUri }) {
    const t = (await http(`${API()}/oauth/token`, { method: 'POST', headers: { authorization: basic() }, form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri } })).data;
    return accountsFor(t);
  },
};

async function refresh(creds) {
  const t = (await http(`${API()}/oauth/token`, { method: 'POST', headers: { authorization: basic() }, form: { grant_type: 'refresh_token', refresh_token: creds.refresh_token } })).data;
  return { credentials: { access_token: t.access_token, refresh_token: t.refresh_token || creds.refresh_token }, token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() };
}

async function uploadVideo(token, m) {
  const reg = (await http(`${API()}/media`, { method: 'POST', headers: H(token), json: { media_type: 'video' } })).data;
  const fd = new FormData();
  for (const [k, v] of Object.entries(reg.upload_parameters || {})) fd.set(k, v);
  fd.set('file', new Blob([readBytes(m)], { type: m.mime }), m.filename);
  await http(reg.upload_url, { method: 'POST', body: fd, timeout: 20 * 60e3 });
  for (let i = 0; i < 120; i++) {
    const st = (await http(`${API()}/media/${reg.media_id}`, { headers: H(token) })).data;
    if (st.status === 'succeeded') return reg.media_id;
    if (st.status === 'failed') throw new PlatformError('Pinterest could not process the video.');
    await sleep(5000);
  }
  throw new PlatformError('Pinterest video still processing after 10 minutes', { retryable: true });
}

async function publish({ account, creds, body, options, media }) {
  const token = creds.access_token;
  const board_id = options.board_id || account.meta?.board_id;
  if (!board_id) throw new PlatformError('Pick a Pinterest board for this account (Accounts page) or pass options.board_id.');
  const images = media.filter((m) => m.kind === 'image');
  const video = media.find((m) => m.kind === 'video');
  let media_source;
  if (video) {
    const cover = images[0] ? hostedUrl(images[0]) : null;
    media_source = { source_type: 'video_id', media_id: await uploadVideo(token, video), ...(cover ? { cover_image_url: cover } : { cover_image_key_frame_time: 1 }) };
  } else if (images.length > 1) {
    const items = images.slice(0, 5).map((m) => ({ url: hostedUrl(m), title: undefined }));
    if (items.some((i) => !i.url)) throw new PlatformError('Pinterest carousels load images from URLs. Set PRIMETIME_PUBLIC_URL or use hosted images.');
    media_source = { source_type: 'multiple_image_urls', items };
  } else if (images.length === 1) {
    const m = images[0];
    media_source = ['image/jpeg', 'image/png'].includes(m.mime)
      ? { source_type: 'image_base64', content_type: m.mime, data: readBytes(m).toString('base64') }
      : { source_type: 'image_url', url: hostedUrl(m) };
    if (media_source.source_type === 'image_url' && !media_source.url) throw new PlatformError(`Pinterest takes JPEG or PNG uploads; ${m.filename} is ${m.mime}. Convert it, or set PRIMETIME_PUBLIC_URL.`);
  } else throw new PlatformError('Pinterest needs an image or video.');
  const lines = body.split('\n');
  const title = (options.title || lines[0] || '').slice(0, 100);
  const description = (options.title ? body : lines.slice(1).join('\n').trim() || body).slice(0, 800);
  const pin = (await http(`${API()}/pins`, { method: 'POST', headers: H(token), commit: true, json: { board_id, title, description, link: options.link || undefined, alt_text: images[0]?.alt || options.alt_text || undefined, media_source } })).data;
  return { externalId: pin.id, url: `https://www.pinterest.com/pin/${pin.id}/` };
}

async function metrics({ creds, target }) {
  const day = (d) => d.toISOString().slice(0, 10);
  const start = new Date(target.published_at);
  const { data } = await http(`${API()}/pins/${target.external_id}/analytics`, { headers: H(creds.access_token), query: { start_date: day(start), end_date: day(new Date()), metric_types: 'IMPRESSION,SAVE,PIN_CLICK,OUTBOUND_CLICK,TOTAL_COMMENTS,TOTAL_REACTIONS' } });
  const s = data.all?.summary_metrics || {};
  return { views: s.IMPRESSION, saves: s.SAVE, clicks: (s.PIN_CLICK || 0) + (s.OUTBOUND_CLICK || 0), comments: s.TOTAL_COMMENTS, likes: s.TOTAL_REACTIONS, raw: s };
}

const stats = async ({ creds }) => (await http(`${API()}/user_account`, { headers: H(creds.access_token) })).data.follower_count;

export default { id: 'pinterest', oauth, refresh, publish, metrics, stats };
