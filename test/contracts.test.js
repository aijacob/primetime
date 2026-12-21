// Contract tests: every platform driver runs its real publish code against a fake HTTP layer that
// answers like the platform's documented API. Checks call order, endpoints, headers and payloads.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PRIMETIME_PUBLIC_URL = 'https://pt.example.com';
process.env.PRIMETIME_FAST = '1';
for (const k of ['META_APP_ID', 'META_APP_SECRET', 'X_CLIENT_ID', 'LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'REDDIT_CLIENT_ID', 'PINTEREST_APP_ID', 'PINTEREST_APP_SECRET']) process.env[k] = 'test';

const { drivers } = await import('../src/platforms/index.js');
const { saveBuffer } = await import('../src/media.js');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(300, 2)]);
const img = await saveBuffer(JPEG, 'card.jpg', 'image/jpeg');
const img2 = await saveBuffer(JPEG, 'card2.jpg', 'image/jpeg');
const vid = await saveBuffer(MP4, 'reel.mp4', 'video/mp4');

let calls = [];
let routes = [];
const realFetch = globalThis.fetch;
async function bodyOf(b) {
  if (b == null) return null;
  if (typeof b === 'string') { try { return JSON.parse(b); } catch { return b; } }
  if (b instanceof URLSearchParams) return Object.fromEntries(b);
  if (b instanceof FormData) { const o = {}; for (const [k, v] of b) o[k] = typeof v === 'string' ? v : `<file ${v.name} ${v.size}b>`; return o; }
  if (Buffer.isBuffer(b) || b instanceof Uint8Array) return `<${b.length} bytes>`;
  return String(b);
}
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const h = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const call = { method: init.method || 'GET', url, headers: h, body: await bodyOf(init.body) };
  calls.push(call);
  const r = routes.find(([m, re]) => m === call.method && re.test(url));
  if (!r) return new Response(JSON.stringify({ error: `unmocked ${call.method} ${url}` }), { status: 404 });
  const out = typeof r[2] === 'function' ? r[2](call) : r[2];
  const wrapped = typeof out.status === 'number' || 'body' in out || 'headers' in out;
  const payload = wrapped ? out.body : out;
  return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload ?? {}), { status: wrapped && typeof out.status === 'number' ? out.status : 200, headers: { 'content-type': 'application/json', ...(wrapped ? out.headers || {} : {}) } });
};
test.after(() => { globalThis.fetch = realFetch; });
const setup = (r) => { calls = []; routes = r; };
const find = (re, method) => calls.filter((c) => re.test(c.url) && (!method || c.method === method));

test('X: chunked media upload then a two-part thread', async () => {
  setup([
    ['POST', /\/2\/media\/upload\/initialize$/, { data: { id: 'M1' } }],
    ['POST', /\/2\/media\/upload\/M1\/append$/, { body: '' }],
    ['POST', /\/2\/media\/upload\/M1\/finalize$/, { data: { id: 'M1' } }],
    ['POST', /\/2\/tweets$/, (c) => ({ data: { id: c.body.reply ? 'T2' : 'T1' } })],
  ]);
  const r = await drivers.x.publish({ account: { handle: 'aijacob' }, creds: { access_token: 'tok' }, body: 'Part one\n---\nPart two', media: [img], options: {} });
  const init = find(/initialize/)[0];
  assert.equal(init.body.media_category, 'tweet_image');
  assert.equal(find(/append/)[0].body.segment_index, '0');
  const tweets = find(/\/2\/tweets$/);
  assert.deepEqual(tweets[0].body, { text: 'Part one', media: { media_ids: ['M1'] } });
  assert.deepEqual(tweets[1].body.reply, { in_reply_to_tweet_id: 'T1' });
  assert.equal(tweets[0].headers.authorization, 'Bearer tok');
  assert.equal(r.url, 'https://x.com/aijacob/status/T1');
});

test('LinkedIn: image upload, versioned headers, hashtags in little-text', async () => {
  setup([
    ['POST', /\/rest\/images\?action=initializeUpload$/, { value: { uploadUrl: 'https://www.linkedin.com/dms-uploads/abc', image: 'urn:li:image:I1' } }],
    ['PUT', /dms-uploads\/abc$/, { body: '' }],
    ['POST', /\/rest\/posts$/, { status: 201, body: '', headers: { 'x-restli-id': 'urn:li:share:99' } }],
  ]);
  const r = await drivers.linkedin.publish({ account: { meta: { author_urn: 'urn:li:person:abc' } }, creds: { access_token: 'tok' }, body: 'Rebrand done (21 days) #Branding', media: [img], options: {} });
  const post = find(/\/rest\/posts$/)[0];
  assert.equal(post.headers['linkedin-version'], '202605');
  assert.equal(post.headers['x-restli-protocol-version'], '2.0.0');
  assert.equal(post.body.commentary, 'Rebrand done \\(21 days\\) {hashtag|\\#|Branding}');
  assert.equal(post.body.content.media.id, 'urn:li:image:I1');
  assert.equal(post.body.author, 'urn:li:person:abc');
  assert.equal(r.externalId, 'urn:li:share:99');
});

test('Instagram: image from public URL, then a reel by resumable upload', async () => {
  const igRoutes = [
    ['GET', /\/IG1\/content_publishing_limit/, { data: [{ quota_usage: 2, config: { quota_total: 100 } }] }],
    ['POST', /\/IG1\/media$/, (c) => (c.body.upload_type === 'resumable' ? { id: 'C2', uri: 'https://rupload.facebook.com/ig-api-upload/v27.0/C2' } : { id: 'C1' })],
    ['POST', /rupload\.facebook\.com\/ig-api-upload/, { success: true }],
    ['GET', /\/C[12]\?/, { status_code: 'FINISHED' }],
    ['POST', /\/IG1\/media_publish$/, { id: 'P1' }],
    ['GET', /\/P1\?/, { permalink: 'https://www.instagram.com/p/abc/' }],
  ];
  setup(igRoutes);
  const acct = { external_id: 'IG1' };
  const r = await drivers.instagram.publish({ account: acct, creds: { access_token: 'pt' }, body: 'Caption #branding', media: [img], options: {}, format: 'auto' });
  const create = find(/\/IG1\/media$/)[0];
  assert.match(create.body.image_url, /^https:\/\/pt\.example\.com\/m\//);
  assert.equal(create.body.caption, 'Caption #branding');
  assert.equal(find(/media_publish/)[0].body.creation_id, 'C1');
  assert.equal(r.url, 'https://www.instagram.com/p/abc/');
  setup(igRoutes);
  await drivers.instagram.publish({ account: acct, creds: { access_token: 'pt' }, body: 'Reel', media: [vid], options: { first_comment: undefined }, format: 'auto' });
  const reel = find(/\/IG1\/media$/)[0];
  assert.equal(reel.body.media_type, 'REELS');
  assert.equal(reel.body.share_to_feed, 'true');
  const up = find(/rupload/)[0];
  assert.equal(up.headers.offset, '0');
  assert.equal(up.headers.file_size, String(MP4.length));
  assert.equal(up.headers.authorization, 'OAuth pt');
});

test('Instagram carousel builds child containers', async () => {
  setup([
    ['GET', /content_publishing_limit/, { data: [] }],
    ['POST', /\/IG1\/media$/, (c) => ({ id: c.body.media_type === 'CAROUSEL' ? 'CAR' : `K${calls.length}` })],
    ['GET', /\/(K\d+|CAR)\?/, { status_code: 'FINISHED' }],
    ['POST', /media_publish$/, { id: 'P9' }],
    ['GET', /\/P9\?/, { permalink: 'x' }],
  ]);
  await drivers.instagram.publish({ account: { external_id: 'IG1' }, creds: { access_token: 'pt' }, body: 'Swipe', media: [img, img2], options: {}, format: 'carousel' });
  const creates = find(/\/IG1\/media$/);
  assert.equal(creates.filter((c) => c.body.is_carousel_item === 'true').length, 2);
  const parent = creates.find((c) => c.body.media_type === 'CAROUSEL');
  assert.equal(parent.body.children.split(',').length, 2);
});

test('Facebook: text post to the Page feed, then a photo upload', async () => {
  setup([['POST', /\/PAGE\/feed$/, { id: 'PAGE_1' }], ['POST', /\/PAGE\/photos$/, { id: 'PH', post_id: 'PAGE_2' }]]);
  const r = await drivers.facebook.publish({ account: { external_id: 'PAGE' }, creds: { access_token: 'pt' }, body: 'Hello', media: [], options: {}, format: 'auto' });
  assert.equal(find(/feed/)[0].body.message, 'Hello');
  assert.equal(r.url, 'https://www.facebook.com/PAGE_1');
  const r2 = await drivers.facebook.publish({ account: { external_id: 'PAGE' }, creds: { access_token: 'pt' }, body: 'Photo', media: [img], options: {}, format: 'auto' });
  assert.match(find(/photos/)[0].body.source, /<file card\.jpg/);
  assert.equal(r2.externalId, 'PAGE_2');
});

test('Threads: text with link attachment', async () => {
  setup([
    ['POST', /\/U1\/threads$/, { id: 'TC' }],
    ['GET', /\/TC\?/, { status: 'FINISHED' }],
    ['POST', /\/U1\/threads_publish$/, { id: 'TH1' }],
    ['GET', /\/TH1\?/, { permalink: 'https://www.threads.com/@oldport/post/x' }],
  ]);
  await drivers.threads.publish({ account: { external_id: 'U1' }, creds: { access_token: 't' }, body: 'New case study', media: [], options: { link: 'https://oldport.ae/work' } });
  const c = find(/\/U1\/threads$/)[0];
  assert.equal(c.body.media_type, 'TEXT');
  assert.equal(c.body.link_attachment, 'https://oldport.ae/work');
});

test('TikTok: creator info, single-chunk upload, publish status', async () => {
  setup([
    ['POST', /creator_info\/query/, { data: { privacy_level_options: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'], max_video_post_duration_sec: 600 }, error: { code: 'ok' } }],
    ['POST', /post\/publish\/video\/init/, { data: { publish_id: 'v_pub_1', upload_url: 'https://open-upload.tiktokapis.com/upload/x' }, error: { code: 'ok' } }],
    ['PUT', /open-upload\.tiktokapis\.com/, { status: 201, body: '' }],
    ['POST', /status\/fetch/, { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [7123] }, error: { code: 'ok' } }],
  ]);
  const r = await drivers.tiktok.publish({ creds: { access_token: 'tt' }, body: 'Logo vs brand #branding', options: {}, media: [vid] });
  const init = find(/video\/init/)[0];
  assert.equal(init.body.post_info.privacy_level, 'PUBLIC_TO_EVERYONE');
  assert.deepEqual(init.body.source_info, { source: 'FILE_UPLOAD', video_size: MP4.length, chunk_size: MP4.length, total_chunk_count: 1 });
  const put = find(/open-upload/)[0];
  assert.equal(put.headers['content-range'], `bytes 0-${MP4.length - 1}/${MP4.length}`);
  assert.equal(r.externalId, '7123');
});

test('TikTok inbox mode sends a draft', async () => {
  setup([
    ['POST', /inbox\/video\/init/, { data: { publish_id: 'v_inbox_1', upload_url: 'https://open-upload.tiktokapis.com/upload/y' }, error: { code: 'ok' } }],
    ['PUT', /open-upload/, { status: 201, body: '' }],
    ['POST', /status\/fetch/, { data: { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } }],
  ]);
  const r = await drivers.tiktok.publish({ creds: { access_token: 'tt' }, body: 'Draft', options: { tiktok_mode: 'inbox' }, media: [vid] });
  assert.equal(find(/creator_info/).length, 0);
  assert.equal(r.extra.inbox, true);
});

test('YouTube: resumable upload with title from the first line', async () => {
  setup([
    ['POST', /upload\/youtube\/v3\/videos/, { body: '', headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=U' } }],
    ['PUT', /upload_id=U/, { id: 'YT1' }],
  ]);
  const r = await drivers.youtube.publish({ creds: { access_token: 'g' }, body: 'Why your logo is not your brand\nA 60 second explainer. #branding', options: {}, media: [vid] });
  const init = find(/uploadType=resumable/)[0];
  assert.equal(init.body.snippet.title, 'Why your logo is not your brand');
  assert.deepEqual(init.body.snippet.tags, ['branding']);
  assert.equal(init.headers['x-upload-content-length'], String(MP4.length));
  assert.equal(r.externalId, 'YT1');
});

test('Reddit: self post with title and subreddit', async () => {
  setup([['POST', /oauth\.reddit\.com\/api\/submit/, { json: { errors: [], data: { name: 't3_abc', url: 'https://reddit.com/r/SideProject/comments/abc' } } }]]);
  const r = await drivers.reddit.publish({ creds: { access_token: 'r' }, body: 'Body', options: { subreddit: 'r/SideProject', title: 'I built a scheduler' }, media: [] });
  const c = calls[0];
  assert.equal(c.body.sr, 'SideProject');
  assert.equal(c.body.kind, 'self');
  assert.match(c.headers['user-agent'], /primetime/);
  assert.equal(r.externalId, 't3_abc');
});

test('Bluesky: session, blob upload, record with facets', async () => {
  setup([
    ['POST', /createSession/, { accessJwt: 'jwt', did: 'did:plc:1', handle: 'oldport.bsky.social' }],
    ['POST', /uploadBlob/, { blob: { $type: 'blob', ref: { $link: 'b1' }, mimeType: 'image/jpeg', size: 204 } }],
    ['POST', /createRecord/, { uri: 'at://did:plc:1/app.bsky.feed.post/3k', cid: 'c' }],
  ]);
  const r = await drivers.bluesky.publish({ creds: { identifier: 'oldport.bsky.social', app_password: 'x' }, body: 'New work #design https://oldport.ae', options: {}, media: [img] });
  const rec = find(/createRecord/)[0].body.record;
  assert.equal(rec.embed.$type, 'app.bsky.embed.images');
  assert.equal(rec.facets.length, 2);
  assert.equal(r.url, 'https://bsky.app/profile/oldport.bsky.social/post/3k');
});

test('Pinterest: image pin as base64 on the chosen board', async () => {
  setup([['POST', /\/v5\/pins$/, { id: 'PIN1' }]]);
  const r = await drivers.pinterest.publish({ account: { meta: { board_id: 'B1' } }, creds: { access_token: 'p' }, body: 'Brand checklist for founders\nTen questions to answer before you design anything.', options: { link: 'https://oldport.ae/checklist' }, media: [img] });
  const b = calls[0].body;
  assert.equal(b.board_id, 'B1');
  assert.equal(b.title, 'Brand checklist for founders');
  assert.equal(b.media_source.source_type, 'image_base64');
  assert.equal(b.media_source.content_type, 'image/jpeg');
  assert.equal(b.link, 'https://oldport.ae/checklist');
  assert.equal(r.url, 'https://www.pinterest.com/pin/PIN1/');
});

test('Telegram: photo with caption, then an album', async () => {
  setup([
    ['POST', /sendPhoto$/, { ok: true, result: { message_id: 5, chat: { id: -1001, username: 'oldport' } } }],
    ['POST', /sendMediaGroup$/, { ok: true, result: [{ message_id: 6, chat: { id: -1001, username: 'oldport' } }] }],
  ]);
  const acct = { meta: { chat_id: -1001, username: 'oldport' } };
  const r = await drivers.telegram.publish({ account: acct, creds: { bot_token: 'BOT' }, body: 'Studio news', options: {}, media: [img] });
  assert.match(calls[0].url, /\/botBOT\/sendPhoto$/);
  assert.equal(calls[0].body.caption, 'Studio news');
  assert.equal(r.url, 'https://t.me/oldport/5');
  await drivers.telegram.publish({ account: acct, creds: { bot_token: 'BOT' }, body: 'Album', options: {}, media: [img, vid] });
  const group = JSON.parse(find(/sendMediaGroup/)[0].body.media);
  assert.deepEqual(group.map((g) => g.type), ['photo', 'video']);
  assert.equal(group[0].caption, 'Album');
});

test('Discord: webhook with files and mentions disabled', async () => {
  setup([['POST', /discord\.com\/api\/webhooks/, { id: 'D1', channel_id: 'CH' }]]);
  const r = await drivers.discord.publish({ account: { meta: { guild_id: 'G' } }, creds: { webhook_url: 'https://discord.com/api/webhooks/1/abc' }, body: 'Launch @everyone', options: {}, media: [img] });
  assert.match(calls[0].url, /\?wait=true$/);
  const payload = JSON.parse(calls[0].body.payload_json);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
  assert.match(calls[0].body['files[0]'], /card\.jpg/);
  assert.equal(r.url, 'https://discord.com/channels/G/CH/D1');
});

test('Mastodon: media upload and an idempotent status', async () => {
  setup([
    ['POST', /\/api\/v2\/media$/, { id: 'A1', url: 'https://files/x.jpg' }],
    ['POST', /\/api\/v1\/statuses$/, { id: 'S1', url: 'https://mastodon.social/@oldport/S1' }],
  ]);
  const r = await drivers.mastodon.publish({ creds: { instance: 'https://mastodon.social', access_token: 'm' }, body: 'Hello fediverse #design', options: {}, media: [img], target: { id: 't_1' } });
  const st = find(/statuses/)[0];
  assert.deepEqual(st.body.media_ids, ['A1']);
  assert.equal(st.headers['idempotency-key'], 't_1-0');
  assert.equal(r.externalId, 'S1');
});

test('Metrics parsers read each platform\'s numbers', async () => {
  setup([['GET', /\/2\/tweets\/T1/, { data: { public_metrics: { impression_count: 900, like_count: 20, reply_count: 4, retweet_count: 3, quote_count: 1, bookmark_count: 6 } } }]]);
  const m = await drivers.x.metrics({ creds: { access_token: 'x' }, target: { external_id: 'T1' } });
  assert.deepEqual([m.views, m.likes, m.comments, m.shares, m.saves], [900, 20, 4, 4, 6]);
  setup([['GET', /\/P1\/insights/, { data: [{ name: 'views', values: [{ value: 5000 }] }, { name: 'saved', values: [{ value: 40 }] }, { name: 'shares', values: [{ value: 12 }] }] }]]);
  const ig = await drivers.instagram.metrics({ creds: { access_token: 'x' }, target: { external_id: 'P1' } });
  assert.deepEqual([ig.views, ig.saves, ig.shares], [5000, 40, 12]);
  setup([['GET', /\/pins\/PIN1\/analytics/, { all: { summary_metrics: { IMPRESSION: 300, SAVE: 9, PIN_CLICK: 4, OUTBOUND_CLICK: 2 } } }]]);
  const pin = await drivers.pinterest.metrics({ creds: { access_token: 'p' }, target: { external_id: 'PIN1', published_at: new Date().toISOString() } });
  assert.deepEqual([pin.views, pin.saves, pin.clicks], [300, 9, 6]);
});

test('Errors are classified so nothing double-posts', async () => {
  setup([['POST', /\/2\/tweets$/, { status: 503, body: { title: 'Service Unavailable' } }]]);
  await assert.rejects(drivers.x.publish({ account: { handle: 'a' }, creds: { access_token: 't' }, body: 'hi', media: [], options: {} }), (e) => e.ambiguous && !e.retryable);
  setup([['POST', /\/2\/tweets$/, { status: 401, body: { title: 'Unauthorized' } }]]);
  await assert.rejects(drivers.x.publish({ account: { handle: 'a' }, creds: { access_token: 't' }, body: 'hi', media: [], options: {} }), (e) => e.auth);
  setup([['POST', /\/IG1\/media$/, { status: 400, body: { error: { code: 190, message: 'Error validating access token' } } }], ['GET', /content_publishing_limit/, { data: [] }]]);
  await assert.rejects(drivers.instagram.publish({ account: { external_id: 'IG1' }, creds: { access_token: 't' }, body: 'x', media: [img], options: {} }), (e) => e.auth);
});
