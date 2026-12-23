// Facebook Pages + Instagram professional accounts, through one Facebook Login.
import { config } from '../config.js';
import { http, PlatformError, sleep } from '../util.js';
import { requireCred } from '../secrets.js';
import { hostedUrl, ensureJpeg, readBytes } from '../media.js';

const G = () => `https://graph.facebook.com/${config.metaGraphVersion}`;
const GV = () => `https://graph-video.facebook.com/${config.metaGraphVersion}`;

const SCOPES = [
  'pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'read_insights', 'business_management',
  'instagram_basic', 'instagram_content_publish', 'instagram_manage_insights', 'instagram_manage_comments',
];

export const oauth = {
  label: 'Facebook Login (connects your Pages and their linked Instagram accounts)',
  authorize({ redirectUri, state }) {
    const [appId] = requireCred('META_APP_ID', 'META_APP_SECRET');
    const u = new URL(`https://www.facebook.com/${config.metaGraphVersion}/dialog/oauth`);
    u.search = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, scope: SCOPES.join(','), response_type: 'code' });
    return u.toString();
  },
  async exchange({ code, redirectUri }) {
    const [appId, secret] = requireCred('META_APP_ID', 'META_APP_SECRET');
    const short = (await http(`${G()}/oauth/access_token`, { query: { client_id: appId, client_secret: secret, redirect_uri: redirectUri, code } })).data;
    return accountsFromUserToken(short.access_token);
  },
};

export async function accountsFromUserToken(userToken) {
  const [appId, secret] = requireCred('META_APP_ID', 'META_APP_SECRET');
  const long = (await http(`${G()}/oauth/access_token`, { query: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: secret, fb_exchange_token: userToken } })).data;
  const pages = (await http(`${G()}/me/accounts`, { query: { fields: 'id,name,username,access_token,instagram_business_account{id,username,name}', limit: 100, access_token: long.access_token } })).data.data || [];
  const out = [];
  for (const p of pages) {
    // Page tokens minted from a long-lived user token don't expire.
    out.push({ platform: 'facebook', external_id: p.id, handle: p.username || p.name, display_name: p.name, credentials: { access_token: p.access_token }, meta: { page_id: p.id } });
    const ig = p.instagram_business_account;
    if (ig) out.push({ platform: 'instagram', external_id: ig.id, handle: ig.username, display_name: ig.name || ig.username, credentials: { access_token: p.access_token }, meta: { page_id: p.id } });
  }
  if (!out.length) throw new Error('No Facebook Pages found for this login. Make sure you selected your Pages (and their Instagram accounts) in the Facebook dialog.');
  return out;
}

// ---------- Instagram ----------
async function igCreate(igId, token, params) {
  return (await http(`${G()}/${igId}/media`, { method: 'POST', form: { ...params, access_token: token } })).data;
}

async function igWait(containerId, token, timeoutMs = 10 * 60e3) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const { data } = await http(`${G()}/${containerId}`, { query: { fields: 'status_code,status', access_token: token } });
    if (data.status_code === 'FINISHED') return;
    if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') throw new PlatformError(`Instagram rejected the media: ${data.status || data.status_code}`);
    await sleep(5000);
  }
  throw new PlatformError('Instagram is still processing the media after 10 minutes', { retryable: true });
}

async function igImageUrl(m) {
  const u = hostedUrl(await ensureJpeg(m));
  if (!u) {
    throw new PlatformError('Instagram downloads images from a public URL. Set PRIMETIME_PUBLIC_URL (see docs/public-url.md) or use media that is already hosted online.');
  }
  return u;
}

// Videos go up with Meta's resumable upload, so no public URL is needed.
async function igVideoContainer(igId, token, m, params) {
  const c = await igCreate(igId, token, { ...params, upload_type: 'resumable' });
  const buf = readBytes(m);
  await http(c.uri || `https://rupload.facebook.com/ig-api-upload/${config.metaGraphVersion}/${c.id}`, {
    method: 'POST', body: buf, headers: { authorization: `OAuth ${token}`, offset: '0', file_size: String(buf.length) }, timeout: 15 * 60e3,
  });
  return c.id;
}

async function publishInstagram({ account, creds, body, options, media, format }) {
  const token = creds.access_token;
  const igId = account.external_id;
  if (!media.length) throw new PlatformError('Instagram posts need at least one image or video.');
  try {
    const { data } = await http(`${G()}/${igId}/content_publishing_limit`, { query: { fields: 'quota_usage,config', access_token: token } });
    const q = data.data?.[0];
    if (q && q.config && q.quota_usage >= q.config.quota_total) throw new PlatformError('Instagram 24h publishing limit reached', { retryable: true, retryAfter: 3600 });
  } catch (e) { if (e.retryable && e.retryAfter) throw e; }

  let creationId;
  const caption = body;
  if (format === 'story') {
    const m = media[0];
    creationId = m.kind === 'video'
      ? await igVideoContainer(igId, token, m, { media_type: 'STORIES' })
      : (await igCreate(igId, token, { media_type: 'STORIES', image_url: await igImageUrl(m) })).id;
  } else if (media.length > 1) {
    const children = [];
    for (const m of media) {
      if (m.kind === 'video') children.push(await igVideoContainer(igId, token, m, { media_type: 'VIDEO', is_carousel_item: 'true' }));
      else children.push((await igCreate(igId, token, { image_url: await igImageUrl(m), is_carousel_item: 'true' })).id);
    }
    for (const c of children) await igWait(c, token);
    creationId = (await igCreate(igId, token, { media_type: 'CAROUSEL', children: children.join(','), caption })).id;
  } else if (media[0].kind === 'video') {
    const extra = {};
    if (options.cover_url) extra.cover_url = options.cover_url;
    if (options.thumb_offset_ms) extra.thumb_offset = options.thumb_offset_ms;
    if (options.collaborators) extra.collaborators = JSON.stringify([].concat(options.collaborators));
    creationId = await igVideoContainer(igId, token, media[0], { media_type: 'REELS', caption, share_to_feed: options.share_to_feed === false ? 'false' : 'true', ...extra });
  } else {
    creationId = (await igCreate(igId, token, { image_url: await igImageUrl(media[0]), caption })).id;
  }
  await igWait(creationId, token);

  const pub = (await http(`${G()}/${igId}/media_publish`, { method: 'POST', form: { creation_id: creationId, access_token: token }, commit: true })).data;
  let url = null;
  try { url = (await http(`${G()}/${pub.id}`, { query: { fields: 'permalink', access_token: token } })).data.permalink; } catch { /* non-fatal */ }
  if (options.first_comment) {
    try { await http(`${G()}/${pub.id}/comments`, { method: 'POST', form: { message: options.first_comment, access_token: token } }); } catch { /* non-fatal */ }
  }
  return { externalId: pub.id, url };
}

async function metricsInstagram({ creds, target }) {
  const token = creds.access_token;
  const tries = ['views,reach,likes,comments,shares,saved,total_interactions', 'reach,likes,comments,shares,saved', 'views,reach,replies,shares'];
  for (const metric of tries) {
    try {
      const { data } = await http(`${G()}/${target.external_id}/insights`, { query: { metric, access_token: token } });
      const v = Object.fromEntries((data.data || []).map((d) => [d.name, d.values?.[0]?.value ?? d.total_value?.value]));
      return { views: v.views, reach: v.reach, likes: v.likes, comments: v.comments ?? v.replies, shares: v.shares, saves: v.saved, raw: v };
    } catch (e) { if (e.auth) throw e; }
  }
  const { data } = await http(`${G()}/${target.external_id}`, { query: { fields: 'like_count,comments_count', access_token: token } });
  return { likes: data.like_count, comments: data.comments_count, raw: data };
}

// ---------- Facebook Pages ----------
function fileForm(fields, m) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) fd.set(k, String(v));
  fd.set('source', new Blob([readBytes(m)], { type: m.mime }), m.filename);
  return fd;
}

async function publishFacebook({ account, creds, body, options, media, format }) {
  const token = creds.access_token;
  const page = account.external_id;
  let postId;
  if (!media.length) {
    postId = (await http(`${G()}/${page}/feed`, { method: 'POST', form: { message: body, link: options.link, access_token: token }, commit: true })).data.id;
  } else if (media.length === 1 && media[0].kind === 'video' && (format === 'reel' || format === 'auto' && media[0].height > media[0].width)) {
    const m = media[0];
    const start = (await http(`${G()}/${page}/video_reels`, { method: 'POST', form: { upload_phase: 'start', access_token: token } })).data;
    const buf = readBytes(m);
    await http(start.upload_url || `https://rupload.facebook.com/video-upload/${config.metaGraphVersion}/${start.video_id}`, {
      method: 'POST', body: buf, headers: { authorization: `OAuth ${token}`, offset: '0', file_size: String(buf.length) }, timeout: 15 * 60e3,
    });
    await http(`${G()}/${page}/video_reels`, { method: 'POST', form: { upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', description: body, access_token: token }, commit: true });
    return { externalId: start.video_id, url: `https://www.facebook.com/reel/${start.video_id}`, extra: { kind: 'reel' } };
  } else if (media.length === 1 && media[0].kind === 'video') {
    const r = (await http(`${GV()}/${page}/videos`, { method: 'POST', body: fileForm({ description: body, title: options.title, access_token: token }, media[0]), commit: true, timeout: 20 * 60e3 })).data;
    return { externalId: r.id, url: `https://www.facebook.com/${page}/videos/${r.id}`, extra: { kind: 'video' } };
  } else if (media.length === 1) {
    const r = (await http(`${G()}/${page}/photos`, { method: 'POST', body: fileForm({ caption: body, access_token: token }, media[0]), commit: true })).data;
    postId = r.post_id || r.id;
  } else {
    const ids = [];
    for (const m of media.filter((x) => x.kind === 'image')) {
      ids.push((await http(`${G()}/${page}/photos`, { method: 'POST', body: fileForm({ published: 'false', access_token: token }, m) })).data.id);
    }
    const form = { message: body, access_token: token };
    ids.forEach((fid, i) => { form[`attached_media[${i}]`] = JSON.stringify({ media_fbid: fid }); });
    postId = (await http(`${G()}/${page}/feed`, { method: 'POST', form, commit: true })).data.id;
  }
  if (options.first_comment && postId) {
    try { await http(`${G()}/${postId}/comments`, { method: 'POST', form: { message: options.first_comment, access_token: token } }); } catch { /* non-fatal */ }
  }
  return { externalId: postId, url: `https://www.facebook.com/${postId}` };
}

async function metricsFacebook({ creds, target }) {
  const token = creds.access_token;
  const kind = target.extra?.kind;
  if (kind === 'reel' || kind === 'video') {
    const out = {};
    try {
      const { data } = await http(`${G()}/${target.external_id}/video_insights`, { query: { access_token: token } });
      const v = Object.fromEntries((data.data || []).map((d) => [d.name, d.values?.[0]?.value]));
      out.views = v.blue_reels_play_count ?? v.fb_reels_total_plays ?? v.total_video_views;
      out.reach = v.post_total_media_view_unique;
      out.raw = v;
    } catch (e) { if (e.auth) throw e; }
    return out;
  }
  const out = {};
  const { data } = await http(`${G()}/${target.external_id}`, { query: { fields: 'shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)', access_token: token } });
  out.likes = data.reactions?.summary?.total_count;
  out.comments = data.comments?.summary?.total_count;
  out.shares = data.shares?.count ?? 0;
  // Meta removed the post_impressions metrics in 2026; these two replaced them.
  for (const [metric, field] of [['post_media_view', 'views'], ['post_total_media_view_unique', 'reach']]) {
    try {
      const r = (await http(`${G()}/${target.external_id}/insights`, { query: { metric, access_token: token } })).data;
      out[field] = r.data?.[0]?.values?.[0]?.value;
    } catch (e) { if (e.auth) throw e; }
  }
  out.raw = data;
  return out;
}

const stats = async ({ account, creds }) => (await http(`${G()}/${account.external_id}`, { query: { fields: 'followers_count', access_token: creds.access_token } })).data.followers_count;

export const facebook = { id: 'facebook', oauth, stats, publish: publishFacebook, metrics: metricsFacebook, manualTokenHelp: 'Paste a user access token from Graph API Explorer with the scopes in docs/platforms.md; primetime swaps it for non-expiring Page tokens.', manualConnect: async ({ token }) => accountsFromUserToken(token) };
export const instagram = { id: 'instagram', oauth, stats, publish: publishInstagram, metrics: metricsInstagram, manualTokenHelp: facebook.manualTokenHelp, manualConnect: facebook.manualConnect };
