import { http, PlatformError } from '../util.js';
import { requireCred, appCred } from '../secrets.js';

const SCOPES = ['identity', 'submit', 'read', 'flair'];
const ua = () => `${process.platform}:primetime:0.1 (by /u/${appCred('REDDIT_USERNAME') || 'primetime'})`;
const basic = () => {
  const [id] = requireCred('REDDIT_CLIENT_ID');
  return 'Basic ' + Buffer.from(`${id}:${appCred('REDDIT_CLIENT_SECRET')}`).toString('base64');
};

export const oauth = {
  label: 'Reddit (needs an approved app under Reddit\'s Responsible Builder Policy)',
  authorize({ redirectUri, state }) {
    const [id] = requireCred('REDDIT_CLIENT_ID');
    const u = new URL('https://www.reddit.com/api/v1/authorize');
    u.search = new URLSearchParams({ client_id: id, response_type: 'code', state, redirect_uri: redirectUri, duration: 'permanent', scope: SCOPES.join(' ') });
    return u.toString();
  },
  async exchange({ code, redirectUri }) {
    const t = (await http('https://www.reddit.com/api/v1/access_token', { method: 'POST', headers: { authorization: basic(), 'user-agent': ua() }, form: { grant_type: 'authorization_code', code, redirect_uri: redirectUri } })).data;
    const me = (await http('https://oauth.reddit.com/api/v1/me', { headers: { authorization: `bearer ${t.access_token}`, 'user-agent': ua() } })).data;
    return [{ platform: 'reddit', external_id: me.id, handle: `u/${me.name}`, display_name: me.name, credentials: { access_token: t.access_token, refresh_token: t.refresh_token }, token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() }];
  },
};

async function refresh(creds) {
  const t = (await http('https://www.reddit.com/api/v1/access_token', { method: 'POST', headers: { authorization: basic(), 'user-agent': ua() }, form: { grant_type: 'refresh_token', refresh_token: creds.refresh_token } })).data;
  return { credentials: { ...creds, access_token: t.access_token }, token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() };
}

async function publish({ creds, body, options, media }) {
  if (!options.subreddit) throw new PlatformError('Reddit posts need a subreddit (options.subreddit).');
  if (!options.title) throw new PlatformError('Reddit posts need a title (options.title).');
  if (media.length) throw new PlatformError('Reddit image/video posts are not supported over the API here. Use the Chrome driver for this account, or post a link.');
  const sr = options.subreddit.replace(/^\/?r\//i, '');
  const form = { api_type: 'json', sr, title: options.title.slice(0, 300), resubmit: 'true', sendreplies: 'true', nsfw: options.nsfw ? 'true' : 'false', spoiler: 'false' };
  if (options.link) { form.kind = 'link'; form.url = options.link; } else { form.kind = 'self'; form.text = body; }
  if (options.flair_id) form.flair_id = options.flair_id;
  if (options.flair_text) form.flair_text = options.flair_text;
  const r = (await http('https://oauth.reddit.com/api/submit', { method: 'POST', headers: { authorization: `bearer ${creds.access_token}`, 'user-agent': ua() }, form, commit: true })).data;
  const errs = r?.json?.errors;
  if (errs?.length) {
    const msg = errs.map((e) => e.join(': ')).join('; ');
    throw new PlatformError(`Reddit: ${msg}`, { retryable: /RATELIMIT/.test(msg), retryAfter: 900 });
  }
  const d = r.json.data;
  return { externalId: d.name, url: d.url };
}

async function metrics({ creds, target }) {
  const d = (await http('https://oauth.reddit.com/api/info', { headers: { authorization: `bearer ${creds.access_token}`, 'user-agent': ua() }, query: { id: target.external_id } })).data?.data?.children?.[0]?.data;
  if (!d) return null;
  return { likes: d.score, comments: d.num_comments, raw: { score: d.score, upvote_ratio: d.upvote_ratio, num_comments: d.num_comments } };
}

export default { id: 'reddit', oauth, refresh, publish, metrics };
