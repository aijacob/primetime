import { http, PlatformError, sleep } from '../util.js';
import { requireCred } from '../secrets.js';
import { config } from '../config.js';
import { readBytes } from '../media.js';

const REST = 'https://api.linkedin.com/rest';
// Products: "Sign In with LinkedIn using OpenID Connect" + "Share on LinkedIn" give these.
// Company pages and post analytics need the Community Management API; add its scopes via
// LINKEDIN_EXTRA_SCOPES="w_organization_social r_organization_social rw_organization_admin r_member_postAnalytics".
const scopes = () => ['openid', 'profile', 'w_member_social', ...(process.env.LINKEDIN_EXTRA_SCOPES || '').split(/[\s,]+/).filter(Boolean)];

const H = (token) => ({ authorization: `Bearer ${token}`, 'linkedin-version': config.linkedinVersion, 'x-restli-protocol-version': '2.0.0' });

/** LinkedIn "little text" format: escape reserved chars, turn #tags into real hashtags. */
export function littleText(s) {
  const esc = (t) => t.replace(/[|{}@[\]()<>\\*_~#]/g, (c) => '\\' + c);
  let out = '';
  let last = 0;
  for (const m of s.matchAll(/(^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]+)/gu)) {
    const start = m.index + m[1].length;
    out += esc(s.slice(last, start)) + `{hashtag|\\#|${m[2]}}`;
    last = start + 1 + m[2].length;
  }
  return out + esc(s.slice(last));
}

export const oauth = {
  label: 'LinkedIn (profile, plus company pages if your app has Community Management access)',
  authorize({ redirectUri, state }) {
    const [id] = requireCred('LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET');
    const u = new URL('https://www.linkedin.com/oauth/v2/authorization');
    u.search = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: redirectUri, state, scope: scopes().join(' ') });
    return u.toString();
  },
  async exchange({ code, redirectUri }) {
    const [id, secret] = requireCred('LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET');
    const t = (await http('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: id, client_secret: secret } })).data;
    return accountsFor(t);
  },
};

async function accountsFor(t) {
  const creds = { access_token: t.access_token, refresh_token: t.refresh_token };
  const token_expires_at = new Date(Date.now() + (t.expires_in || 5184000) * 1000).toISOString();
  const me = (await http('https://api.linkedin.com/v2/userinfo', { headers: { authorization: `Bearer ${t.access_token}` } })).data;
  const out = [{ platform: 'linkedin', external_id: `person:${me.sub}`, handle: me.name, display_name: me.name, credentials: creds, token_expires_at, meta: { author_urn: `urn:li:person:${me.sub}` } }];
  if (scopes().includes('w_organization_social')) {
    try {
      const acl = (await http(`${REST}/organizationAcls`, { headers: H(t.access_token), query: { q: 'roleAssignee', role: 'ADMINISTRATOR', state: 'APPROVED' } })).data;
      for (const el of acl.elements || []) {
        const orgUrn = el.organization;
        const orgId = orgUrn.split(':').pop();
        let name = orgUrn;
        try { const o = (await http(`${REST}/organizations/${orgId}`, { headers: H(t.access_token) })).data; name = o.localizedName || name; } catch { /* keep urn */ }
        out.push({ platform: 'linkedin', external_id: `org:${orgId}`, handle: name, display_name: `${name} (page)`, credentials: creds, token_expires_at, meta: { author_urn: orgUrn } });
      }
    } catch { /* org access not granted */ }
  }
  return out;
}

async function refresh(creds) {
  if (!creds.refresh_token) return null; // only partner apps get refresh tokens; others reconnect every ~60 days
  const [id, secret] = requireCred('LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET');
  const t = (await http('https://www.linkedin.com/oauth/v2/accessToken', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: creds.refresh_token, client_id: id, client_secret: secret } })).data;
  return { credentials: { access_token: t.access_token, refresh_token: t.refresh_token || creds.refresh_token }, token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() };
}

async function uploadImage(token, owner, m) {
  const v = (await http(`${REST}/images?action=initializeUpload`, { method: 'POST', headers: H(token), json: { initializeUploadRequest: { owner } } })).data.value;
  await http(v.uploadUrl, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': m.mime }, body: readBytes(m), timeout: 5 * 60e3 });
  return v.image;
}

async function uploadVideo(token, owner, m) {
  const buf = readBytes(m);
  const v = (await http(`${REST}/videos?action=initializeUpload`, { method: 'POST', headers: H(token), json: { initializeUploadRequest: { owner, fileSizeBytes: buf.length, uploadCaptions: false, uploadThumbnail: false } } })).data.value;
  const etags = [];
  for (const ins of v.uploadInstructions) {
    const res = await http(ins.uploadUrl, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: buf.subarray(ins.firstByte, ins.lastByte + 1), timeout: 10 * 60e3 });
    etags.push(res.headers.get('etag'));
  }
  await http(`${REST}/videos?action=finalizeUpload`, { method: 'POST', headers: H(token), json: { finalizeUploadRequest: { video: v.video, uploadToken: v.uploadToken || '', uploadedPartIds: etags } } });
  for (let i = 0; i < 90; i++) {
    const st = (await http(`${REST}/videos/${encodeURIComponent(v.video)}`, { headers: H(token) })).data;
    if (st.status === 'AVAILABLE') break;
    if (st.status === 'PROCESSING_FAILED') throw new PlatformError('LinkedIn could not process the video');
    await sleep(5000);
  }
  return v.video;
}

async function publish({ account, creds, body, options, media }) {
  const token = creds.access_token;
  const author = account.meta.author_urn;
  const post = {
    author, commentary: littleText(body), visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
  };
  const videos = media.filter((m) => m.kind === 'video');
  const images = media.filter((m) => m.kind === 'image');
  if (videos.length) post.content = { media: { id: await uploadVideo(token, author, videos[0]), title: options.title } };
  else if (images.length === 1) post.content = { media: { id: await uploadImage(token, author, images[0]), altText: images[0].alt || undefined } };
  else if (images.length > 1) {
    const ids = [];
    for (const m of images) ids.push({ id: await uploadImage(token, author, m), altText: m.alt || undefined });
    post.content = { multiImage: { images: ids } };
  } else if (options.link) post.content = { article: { source: options.link, title: options.link_title || options.link } };
  const res = await http(`${REST}/posts`, { method: 'POST', headers: H(token), json: post, commit: true });
  const urn = res.headers.get('x-restli-id') || res.data?.id;
  if (options.first_comment && urn) {
    try { await http(`${REST}/socialActions/${encodeURIComponent(urn)}/comments`, { method: 'POST', headers: H(token), json: { actor: author, object: urn, message: { text: options.first_comment } } }); } catch { /* optional */ }
  }
  return { externalId: urn, url: `https://www.linkedin.com/feed/update/${urn}/` };
}

async function metrics({ account, creds, target }) {
  const token = creds.access_token;
  const urn = target.external_id;
  const enc = encodeURIComponent(urn);
  if (account.meta.author_urn.includes(':organization:')) {
    const key = urn.includes(':share:') ? 'shares' : 'ugcPosts';
    const url = `${REST}/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(account.meta.author_urn)}&${key}=List(${enc})`;
    const s = (await http(url, { headers: H(token) })).data.elements?.[0]?.totalShareStatistics || {};
    return { views: s.impressionCount, reach: s.uniqueImpressionsCount, likes: s.likeCount, comments: s.commentCount, shares: s.shareCount, clicks: s.clickCount, raw: s };
  }
  const out = {};
  const kind = urn.includes(':share:') ? 'share' : 'ugc';
  for (const [q, field] of [['IMPRESSION', 'views'], ['MEMBERS_REACHED', 'reach'], ['REACTION', 'likes'], ['COMMENT', 'comments'], ['RESHARE', 'shares']]) {
    try {
      const url = `${REST}/memberCreatorPostAnalytics?q=entity&entity=(${kind}:${enc})&queryType=${q}&aggregation=TOTAL`;
      out[field] = (await http(url, { headers: H(token) })).data.elements?.[0]?.count;
    } catch (e) {
      if (e.status === 403) throw new PlatformError('LinkedIn post analytics need the r_member_postAnalytics scope (Community Management API). Enter numbers by hand or import a CSV instead.', { status: 403 });
      throw e;
    }
  }
  return out;
}

async function stats({ account, creds }) {
  const urn = account.meta.author_urn;
  if (urn.includes(':organization:')) return (await http(`${REST}/networkSizes/${encodeURIComponent(urn)}`, { headers: H(creds.access_token), query: { edgeType: 'COMPANY_FOLLOWED_BY_MEMBER' } })).data.firstDegreeSize;
  if (!scopes().includes('r_member_profileAnalytics')) return undefined;
  return (await http(`${REST}/memberFollowersCount`, { headers: H(creds.access_token), query: { q: 'me' } })).data.elements?.[0]?.memberFollowersCount;
}

export default {
  id: 'linkedin', oauth, refresh, publish, metrics, stats,
  manualTokenHelp: 'Paste an access token from LinkedIn\'s token generator (scopes: openid profile w_member_social).',
  async manualConnect({ token }) { return accountsFor({ access_token: token, expires_in: 55 * 86400 }); },
};
