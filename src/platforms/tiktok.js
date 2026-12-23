import { http, PlatformError, sleep } from '../util.js';
import { requireCred } from '../secrets.js';
import { readBytes, hostedUrl } from '../media.js';

const API = 'https://open.tiktokapis.com/v2';
const SCOPES = ['user.info.basic', 'video.publish', 'video.upload', 'video.list'];
const H = (t) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json; charset=UTF-8' });

function tokenToAccount(t, me) {
  return {
    platform: 'tiktok', external_id: t.open_id, handle: me?.username || me?.display_name || t.open_id, display_name: me?.display_name,
    credentials: { access_token: t.access_token, refresh_token: t.refresh_token },
    token_expires_at: new Date(Date.now() + (t.expires_in || 86400) * 1000).toISOString(),
  };
}

async function me(token) {
  try { return (await http(`${API}/user/info/`, { headers: H(token), query: { fields: 'open_id,display_name,username' } })).data.data?.user; } catch { return null; }
}

export const oauth = {
  label: 'TikTok (Login Kit + Content Posting API)',
  authorize({ redirectUri, state }) {
    const [key] = requireCred('TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET');
    const u = new URL('https://www.tiktok.com/v2/auth/authorize/');
    u.search = new URLSearchParams({ client_key: key, scope: SCOPES.join(','), response_type: 'code', redirect_uri: redirectUri, state });
    return u.toString();
  },
  async exchange({ code, redirectUri }) {
    const [key, secret] = requireCred('TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET');
    const t = (await http(`${API}/oauth/token/`, { method: 'POST', form: { client_key: key, client_secret: secret, code, grant_type: 'authorization_code', redirect_uri: redirectUri } })).data;
    if (t.error) throw new Error(`TikTok: ${t.error_description || t.error}`);
    return [tokenToAccount(t, await me(t.access_token))];
  },
};

async function refresh(creds) {
  const [key, secret] = requireCred('TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET');
  const t = (await http(`${API}/oauth/token/`, { method: 'POST', form: { client_key: key, client_secret: secret, grant_type: 'refresh_token', refresh_token: creds.refresh_token } })).data;
  if (t.error) throw new PlatformError(`TikTok refresh failed: ${t.error_description || t.error}`, { auth: true });
  const a = tokenToAccount(t);
  return { credentials: a.credentials, token_expires_at: a.token_expires_at };
}

/** Never quietly post privately: unaudited TikTok apps only get SELF_ONLY, and that is not what a scheduled post is for. */
function privacy(levels, options) {
  const wanted = options.privacy_level || 'PUBLIC_TO_EVERYONE';
  if (!levels.length || levels.includes(wanted)) return wanted;
  throw new PlatformError(`TikTok doesn't allow ${wanted} posts for this app or account (allowed: ${levels.join(', ')}). Until your TikTok app passes its audit, use "Send to my TikTok inbox", or set options.privacy_level to one of those.`, { attention: true });
}

function apiErr(data, commit) {
  const code = data?.error?.code;
  if (code && code !== 'ok') {
    const msg = `TikTok ${code}: ${data.error.message}`;
    if (code === 'unaudited_client_can_only_post_to_private_accounts') throw new PlatformError(msg + '. Until your TikTok app passes the Content Posting audit, use mode "inbox" (draft lands in the TikTok app) or the Chrome driver.');
    if (code === 'spam_risk_too_many_posts' || code === 'rate_limit_exceeded') throw new PlatformError(msg, { retryable: true, retryAfter: 3600 });
    if (code === 'access_token_invalid' || code === 'scope_not_authorized') throw new PlatformError(msg, { auth: true });
    throw new PlatformError(msg, { ambiguous: commit && code === 'internal_error' });
  }
}

/**
 * Two modes:
 *  direct (default) — posts straight to the profile. Public visibility needs an audited TikTok app.
 *  inbox — sends the video to your TikTok inbox as a draft at the scheduled time; you tap Post in the app.
 */
async function publish({ creds, body, options, media }) {
  const token = creds.access_token;
  const mode = options.tiktok_mode || 'direct';
  const videos = media.filter((m) => m.kind === 'video');
  const images = media.filter((m) => m.kind === 'image');
  let publishId;

  if (videos.length) {
    const m = videos[0];
    const size = m.bytes;
    const MIN = 5 * 1024 * 1024;
    const chunk = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
    const count = size <= 64 * 1024 * 1024 ? 1 : Math.floor(size / chunk);
    const source_info = { source: 'FILE_UPLOAD', video_size: size, chunk_size: size < MIN ? size : chunk, total_chunk_count: count };
    let init;
    if (mode === 'inbox') {
      init = (await http(`${API}/post/publish/inbox/video/init/`, { method: 'POST', headers: H(token), json: { source_info } })).data;
    } else {
      const ci = (await http(`${API}/post/publish/creator_info/query/`, { method: 'POST', headers: H(token), json: {} })).data;
      apiErr(ci);
      const privacy_level = privacy(ci.data?.privacy_level_options || [], options);
      if (ci.data?.max_video_post_duration_sec && m.duration > ci.data.max_video_post_duration_sec) {
        throw new PlatformError(`Video is ${Math.round(m.duration)}s; this TikTok account allows ${ci.data.max_video_post_duration_sec}s.`);
      }
      const post_info = {
        title: body.slice(0, 2200), privacy_level,
        disable_comment: !!options.disable_comment, disable_duet: !!options.disable_duet, disable_stitch: !!options.disable_stitch,
        brand_content_toggle: !!options.brand_content, brand_organic_toggle: !!options.brand_organic, is_aigc: !!options.is_aigc,
      };
      if (options.cover_ms != null) post_info.video_cover_timestamp_ms = options.cover_ms;
      init = (await http(`${API}/post/publish/video/init/`, { method: 'POST', headers: H(token), json: { post_info, source_info } })).data;
    }
    apiErr(init);
    publishId = init.data.publish_id;
    const buf = readBytes(m);
    for (let i = 0; i < count; i++) {
      const startB = i * source_info.chunk_size;
      const endB = i === count - 1 ? size - 1 : startB + source_info.chunk_size - 1;
      await http(init.data.upload_url, {
        method: 'PUT', body: buf.subarray(startB, endB + 1), timeout: 15 * 60e3, commit: i === count - 1,
        headers: { 'content-type': m.mime === 'video/quicktime' ? 'video/quicktime' : 'video/mp4', 'content-range': `bytes ${startB}-${endB}/${size}` },
      });
    }
  } else if (images.length) {
    if (images.some((m) => !hostedUrl(m))) throw new PlatformError('TikTok photo posts pull images from a public URL on a domain you verified with TikTok. Set PRIMETIME_PUBLIC_URL and verify it in the TikTok developer portal.');
    const ci = mode === 'inbox' ? null : (await http(`${API}/post/publish/creator_info/query/`, { method: 'POST', headers: H(token), json: {} })).data;
    const payload = {
      post_info: { title: (options.title || body.split('\n')[0]).slice(0, 90), description: body.slice(0, 4000), auto_add_music: options.auto_add_music !== false },
      source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: images.slice(0, 35).map(hostedUrl) },
      post_mode: mode === 'inbox' ? 'MEDIA_UPLOAD' : 'DIRECT_POST', media_type: 'PHOTO',
    };
    if (mode !== 'inbox') payload.post_info.privacy_level = privacy(ci?.data?.privacy_level_options || [], options);
    const init = (await http(`${API}/post/publish/content/init/`, { method: 'POST', headers: H(token), json: payload, commit: true })).data;
    apiErr(init, true);
    publishId = init.data.publish_id;
  } else {
    throw new PlatformError('TikTok posts need a video or photos.');
  }

  // Wait for TikTok to finish processing (usually under a minute).
  for (let i = 0; i < 36; i++) {
    await sleep(5000);
    // The upload is already with TikTok. If a status check fails, keep checking; starting over would post twice.
    const st = await status(token, publishId).catch(() => ({}));
    if (st.status === 'PUBLISH_COMPLETE' || st.status === 'SEND_TO_USER_INBOX') {
      const pid = st.publicaly_available_post_id?.[0];
      return { externalId: pid ? String(pid) : publishId, url: pid ? `https://www.tiktok.com/@/video/${pid}` : null, extra: { publish_id: publishId, inbox: st.status === 'SEND_TO_USER_INBOX' } };
    }
    if (st.status === 'FAILED') throw new PlatformError(`TikTok failed to publish: ${st.fail_reason || 'unknown reason'}`);
  }
  return { externalId: publishId, url: null, extra: { publish_id: publishId, processing: true } };
}

async function status(token, publishId) {
  const r = (await http(`${API}/post/publish/status/fetch/`, { method: 'POST', headers: H(token), json: { publish_id: publishId } })).data;
  return r.data || {};
}

async function metrics({ creds, target, updateTarget }) {
  const token = creds.access_token;
  let vid = target.external_id;
  if (vid?.startsWith('v_') || target.extra?.processing) {
    const st = await status(token, target.extra?.publish_id || vid);
    const pid = st.publicaly_available_post_id?.[0];
    if (!pid) return null;
    vid = String(pid);
    updateTarget?.({ external_id: vid, external_url: `https://www.tiktok.com/@/video/${vid}` });
  }
  const r = (await http(`${API}/video/query/`, { method: 'POST', headers: H(token), query: { fields: 'id,view_count,like_count,comment_count,share_count' }, json: { filters: { video_ids: [vid] } } })).data;
  const v = r.data?.videos?.[0];
  if (!v) return null;
  return { views: v.view_count, likes: v.like_count, comments: v.comment_count, shares: v.share_count, raw: v };
}

async function stats({ creds }) {
  // Needs the user.info.stats scope; accounts connected without it just have no follower chart.
  return (await http(`${API}/user/info/`, { headers: H(creds.access_token), query: { fields: 'follower_count' } })).data.data?.user?.follower_count;
}

export default { id: 'tiktok', oauth, refresh, publish, metrics, stats };
