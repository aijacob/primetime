import { http, PlatformError, postChain, splitThread } from '../util.js';
import { readBytes } from '../media.js';

const pds = (creds) => (creds.service || 'https://bsky.social').replace(/\/$/, '');

async function session(creds) {
  return (await http(`${pds(creds)}/xrpc/com.atproto.server.createSession`, { method: 'POST', json: { identifier: creds.identifier, password: creds.app_password } })).data;
}

/** Rich-text facets for links and hashtags (byte offsets into the UTF-8 text). */
export function facets(text) {
  const enc = new TextEncoder();
  const byteAt = (i) => enc.encode(text.slice(0, i)).length;
  const out = [];
  for (const m of text.matchAll(/https?:\/\/[^\s)]+[^\s).,!?:;"']/g)) {
    out.push({ index: { byteStart: byteAt(m.index), byteEnd: byteAt(m.index + m[0].length) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }] });
  }
  for (const m of text.matchAll(/(^|\s)#([\p{L}\p{N}_]+)/gu)) {
    const start = m.index + m[1].length;
    out.push({ index: { byteStart: byteAt(start), byteEnd: byteAt(start + 1 + m[2].length) }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[2] }] });
  }
  return out;
}

async function publish({ creds, body, options, media, progress }) {
  const s = await session(creds);
  const auth = { authorization: `Bearer ${s.accessJwt}` };
  const parts = splitThread(body).filter(Boolean);
  if (!parts.length) parts.push('');
  let rootRef = progress?.done?.[0]; // every reply points at the first post and the one before it
  const done = await postChain(parts, progress, async (text, prev, i) => {
    const ref = await createPost(s, auth, creds, text, i ? {} : options, i ? [] : media, prev && { root: rootRef, parent: prev });
    rootRef ??= ref;
    return ref;
  });
  return { externalId: done[0].uri, url: `https://bsky.app/profile/${s.handle}/post/${done[0].uri.split('/').pop()}` };
}

async function createPost(s, auth, creds, body, options, media, reply) {
  const record = { $type: 'app.bsky.feed.post', text: body, createdAt: new Date().toISOString(), langs: options.langs || ['en'] };
  if (reply) record.reply = reply;
  const f = facets(body);
  if (f.length) record.facets = f;
  const images = media.filter((m) => m.kind === 'image');
  if (media.some((m) => m.kind === 'video')) throw new PlatformError('Bluesky video upload is not supported yet; use images or a link.');
  if (images.length) {
    const list = [];
    for (const m of images.slice(0, 4)) {
      const blob = (await http(`${pds(creds)}/xrpc/com.atproto.repo.uploadBlob`, { method: 'POST', headers: { ...auth, 'content-type': m.mime }, body: readBytes(m) })).data.blob;
      list.push({ image: blob, alt: m.alt || '', ...(m.width && m.height ? { aspectRatio: { width: m.width, height: m.height } } : {}) });
    }
    record.embed = { $type: 'app.bsky.embed.images', images: list };
  } else if (options.link) {
    record.embed = { $type: 'app.bsky.embed.external', external: { uri: options.link, title: options.link_title || options.link, description: '' } };
  }
  const r = (await http(`${pds(creds)}/xrpc/com.atproto.repo.createRecord`, { method: 'POST', headers: auth, json: { repo: s.did, collection: 'app.bsky.feed.post', record }, commit: true })).data;
  return { uri: r.uri, cid: r.cid };
}

async function metrics({ creds, target }) {
  const s = await session(creds);
  const p = (await http(`${pds(creds)}/xrpc/app.bsky.feed.getPosts`, { headers: { authorization: `Bearer ${s.accessJwt}` }, query: { uris: target.external_id } })).data.posts?.[0];
  if (!p) return null;
  return { likes: p.likeCount, comments: p.replyCount, shares: (p.repostCount || 0) + (p.quoteCount || 0), raw: { likeCount: p.likeCount, repostCount: p.repostCount, replyCount: p.replyCount, quoteCount: p.quoteCount } };
}

async function stats({ creds }) {
  const s = await session(creds);
  return (await http(`${pds(creds)}/xrpc/app.bsky.actor.getProfile`, { headers: { authorization: `Bearer ${s.accessJwt}` }, query: { actor: s.did } })).data.followersCount;
}

export default {
  id: 'bluesky', publish, metrics, stats,
  manualFields: [
    { name: 'identifier', label: 'Handle (e.g. you.bsky.social)' },
    { name: 'app_password', label: 'App password (Settings → Privacy and security → App passwords)', secret: true },
  ],
  manualTokenHelp: 'Bluesky uses an app password, no developer app needed.',
  async manualConnect({ identifier, app_password, service }) {
    const creds = { identifier, app_password, service };
    const s = await session(creds);
    return [{ platform: 'bluesky', external_id: s.did, handle: s.handle, display_name: s.handle, credentials: creds }];
  },
};
