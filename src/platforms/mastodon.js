// Mastodon (and compatible servers). Token from Preferences → Development → New application with
// scopes read:statuses write:statuses write:media read:accounts.
import { http, sleep, postChain, splitThread } from '../util.js';
import { readBytes } from '../media.js';

const base = (creds) => creds.instance.replace(/\/$/, '');
const H = (creds) => ({ authorization: `Bearer ${creds.access_token}` });

async function uploadMedia(creds, m) {
  const fd = new FormData();
  fd.set('file', new Blob([readBytes(m)], { type: m.mime }), m.filename);
  if (m.alt) fd.set('description', m.alt.slice(0, 1500));
  let att = (await http(`${base(creds)}/api/v2/media`, { method: 'POST', headers: H(creds), body: fd, timeout: 10 * 60e3 })).data;
  for (let i = 0; !att.url && i < 60; i++) { await sleep(3000); att = (await http(`${base(creds)}/api/v1/media/${att.id}`, { headers: H(creds) })).data; }
  return att.id;
}

async function publish({ creds, body, options, media, target, progress }) {
  const ids = [];
  if (!progress?.done?.length) for (const m of media.slice(0, 4)) ids.push(await uploadMedia(creds, m));
  const parts = splitThread(body).filter(Boolean);
  if (!parts.length) parts.push('');
  const [first] = await postChain(parts, progress, async (text, prev, i) => {
    const payload = { status: text, visibility: options.visibility || 'public', language: options.language || undefined, spoiler_text: i === 0 ? options.content_warning || undefined : undefined };
    if (i === 0 && ids.length) payload.media_ids = ids;
    if (prev) payload.in_reply_to_id = prev.id;
    // Idempotency-Key makes a retried request return the same status instead of posting twice.
    const s = (await http(`${base(creds)}/api/v1/statuses`, { method: 'POST', headers: { ...H(creds), 'idempotency-key': `${target?.id || 'x'}-${i}` }, json: payload, commit: true })).data;
    return { id: s.id, url: s.url };
  });
  return { externalId: first.id, url: first.url };
}

async function metrics({ creds, target }) {
  const s = (await http(`${base(creds)}/api/v1/statuses/${target.external_id}`, { headers: H(creds) })).data;
  return { likes: s.favourites_count, shares: s.reblogs_count, comments: s.replies_count, raw: { favourites: s.favourites_count, reblogs: s.reblogs_count, replies: s.replies_count } };
}

export default {
  id: 'mastodon', publish, metrics,
  stats: async ({ creds }) => (await http(`${base(creds)}/api/v1/accounts/verify_credentials`, { headers: H(creds) })).data.followers_count,
  manualFields: [
    { name: 'instance', label: 'Server (e.g. https://mastodon.social)' },
    { name: 'access_token', label: 'Access token', secret: true },
  ],
  manualTokenHelp: 'Preferences → Development → New application, scopes read:statuses write:statuses write:media read:accounts.',
  async manualConnect({ instance, access_token }) {
    if (!/^https:\/\//.test(instance || '')) throw new Error('Server must start with https://');
    const creds = { instance, access_token };
    const me = (await http(`${base(creds)}/api/v1/accounts/verify_credentials`, { headers: H(creds) })).data;
    let maxChars = 500;
    try { maxChars = (await http(`${base(creds)}/api/v2/instance`)).data?.configuration?.statuses?.max_characters || 500; } catch { /* default */ }
    const host = new URL(instance).host;
    return [{ platform: 'mastodon', external_id: `${me.id}@${host}`, handle: `${me.username}@${host}`, display_name: me.display_name || me.username, credentials: creds, meta: { max_chars: maxChars } }];
  },
};
