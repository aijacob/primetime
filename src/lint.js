// Pre-publish checks: hard platform limits (errors) and reach advice (warnings/tips).
import { SPECS } from './platforms/specs.js';
import { all, get } from './db.js';
import { splitThread } from './util.js';

const URL_RE = /https?:\/\/[^\s]+/g;
const TAG_RE = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]+)/gu;
const MENTION_RE = /(^|[^\w])@([\w.]+)/g;

/** X's weighted length: URLs are 23, most non-Latin characters and emoji count double. */
export function xLength(text) {
  let n = 0;
  const stripped = text.replace(URL_RE, () => { n += 23; return ''; });
  for (const ch of stripped) {
    const cp = ch.codePointAt(0);
    const light = cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247);
    n += light ? 1 : 2;
  }
  return n;
}

const seg = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
export const graphemes = (t) => (seg ? [...seg.segment(t)].length : [...t].length);

/** Threads counts emoji by their UTF-8 byte length. */
export function threadsLength(text) {
  let n = 0;
  for (const g of seg ? [...seg.segment(text)].map((x) => x.segment) : [...text]) n += /\p{Extended_Pictographic}/u.test(g) ? Buffer.byteLength(g) : 1;
  return n;
}

export function lengthFor(platform, text) {
  if (platform === 'x') return xLength(text);
  if (platform === 'threads') return threadsLength(text);
  if (SPECS[platform]?.countGraphemes) return graphemes(text);
  return [...text].length;
}

export const THREADABLE = ['x', 'threads', 'mastodon', 'bluesky'];

export function lintPost({ platform, body = '', media = [], options = {}, format = 'auto', accountId } = {}) {
  const spec = SPECS[platform];
  const errors = [], warnings = [], tips = [];
  if (!spec) return { errors: [`Unknown platform ${platform}`], warnings, tips };
  const images = media.filter((m) => m.kind === 'image');
  const videos = media.filter((m) => m.kind === 'video');
  const hashtags = [...body.matchAll(TAG_RE)].map((m) => m[2].toLowerCase());
  const mentions = [...body.matchAll(MENTION_RE)];
  const links = body.match(URL_RE) || [];
  const acct = accountId ? get('SELECT meta, driver FROM accounts WHERE id = ?', accountId) : null;
  const acctMeta = JSON.parse(acct?.meta || '{}');
  let max = acctMeta.max_chars || spec.maxChars();
  if (platform === 'telegram' && media.length) max = spec.captionMax;
  const threadable = THREADABLE.includes(platform);
  const parts = threadable ? splitThread(body) : [body];
  const chars = parts.map((p) => lengthFor(platform, p));

  if (!body.trim() && !media.length) errors.push('Nothing to post: add text or media.');
  if (parts.length > 1 && acct?.driver === 'browser') errors.push(`Posting through Chrome can't build a thread. Send one post, or connect ${spec.name} by API.`);
  chars.forEach((c, i) => {
    if (c > max) errors.push(`${parts.length > 1 ? `Part ${i + 1}` : 'Text'} is ${c} characters; ${spec.name} allows ${max}.`);
  });
  if (!threadable && splitThread(body).length > 1 && platform !== 'reddit') warnings.push(`"---" thread splits only work on X, Threads, Mastodon and Bluesky; on ${spec.name} it will post as one block.`);
  if (spec.requiresMedia && !media.length) errors.push(`${spec.name} needs ${spec.requiresVideo ? 'a video' : 'an image or video'}.`);
  if (spec.requiresVideo && !videos.length) errors.push(`${spec.name} needs a video.`);
  if (images.length > spec.maxImages) errors.push(`${spec.name} takes at most ${spec.maxImages} images over the API (you have ${images.length}).`);
  if (videos.length > spec.maxVideos) errors.push(`${spec.name} takes at most ${spec.maxVideos} video${spec.maxVideos === 1 ? '' : 's'}${spec.maxVideos === 0 ? ' over the API' : ''}.`);
  if (spec.mixedMedia === false && images.length && videos.length) errors.push(`${spec.name} can't mix images and video in one post.`);
  if (media.some((m) => m.kind === 'other')) errors.push('One of the files is not an image or video.');

  switch (platform) {
    case 'instagram': {
      if (hashtags.length > 30) errors.push(`Instagram's API refuses more than 30 hashtags (you have ${hashtags.length}).`);
      else if (hashtags.length > 5) warnings.push(`${hashtags.length} hashtags. Instagram limits captions to 5 since December 2025; keep the 3–5 most specific.`);
      if (mentions.length > 20) errors.push('Instagram allows 20 @mentions per caption.');
      if (links.length) warnings.push('Links in Instagram captions are not clickable. Say "link in bio" or use a story link sticker.');
      if (images.some((m) => m.mime !== 'image/jpeg')) tips.push('Non-JPEG images get converted to JPEG before upload (needs ffmpeg).');
      if (format === 'story' && media.length > 1) warnings.push('A story takes one image or video; only the first will be used.');
      if (media.length > 10) warnings.push('Carousels over 10 items may be rejected on some accounts.');
      for (const v of videos) {
        if (v.bytes > 300 * 1024 * 1024) errors.push(`${v.filename} is over Instagram's 300 MB video limit.`);
        if (v.duration && (v.duration < 3 || v.duration > 900)) errors.push(`${v.filename}: reels must be 3 s to 15 min.`);
        if (v.width && v.height && v.height <= v.width) tips.push('Vertical 9:16 video gets far more reach as a reel than landscape.');
      }
      if (format === 'carousel' || media.length > 1) tips.push('Carousels earn saves: end with a slide worth saving.');
      break;
    }
    case 'x':
      if (links.length) warnings.push('X charges $0.20 per API post with a link (vs $0.015 without) and shows link posts to fewer people. Consider putting the link in a reply (add a "---" part).');
      if (hashtags.length > 2) warnings.push('More than 2 hashtags on X usually lowers engagement.');
      break;
    case 'linkedin':
      if (hashtags.length > 5) warnings.push('LinkedIn: keep it to 3–5 hashtags.');
      if (links.length) tips.push('LinkedIn tends to limit posts with outbound links. Put the link in the first comment instead.');
      if (videos.length > 1) errors.push('LinkedIn takes one video per post.');
      break;
    case 'tiktok':
      for (const v of videos) {
        if (v.duration && v.duration > 600) errors.push(`${v.filename} is longer than 10 minutes.`);
        if (v.width && v.height && v.height < v.width) warnings.push('TikTok is vertical-first; landscape video gets letterboxed.');
      }
      if (hashtags.length > 6) warnings.push('TikTok: 3–6 relevant hashtags beat a long list.');
      if (images.length && images.length < 2) tips.push('Photo mode works best with 3+ images.');
      break;
    case 'youtube': {
      const title = options.title || body.split('\n')[0];
      if (!title) errors.push('YouTube needs a title (first line of text or options.title).');
      else if (title.length > 100) errors.push(`YouTube title is ${title.length} characters; the limit is 100.`);
      const v = videos[0];
      if (v?.duration && v.width && v.height && v.height > v.width && v.duration <= 180) tips.push('Vertical and under 3 minutes: this goes out as a Short.');
      break;
    }
    case 'reddit':
      if (!options.subreddit) errors.push('Reddit needs a subreddit (options.subreddit, e.g. "SideProject").');
      if (!options.title) errors.push('Reddit needs a title (options.title).');
      else if (options.title.length > 300) errors.push('Reddit titles max out at 300 characters.');
      if (media.length) errors.push('Reddit media posts need the Chrome driver; over the API this account can post text or links only.');
      tips.push('Read the subreddit rules first. Most ban self-promotion without participation; one post per sub per week is a safe ceiling.');
      break;
    case 'threads':
      if (links.length > 5) errors.push('Threads allows up to 5 links per post.');
      if (options.link) tips.push('The link shows as a preview card on Threads.');
      break;
    case 'bluesky':
      if (videos.length) errors.push('Bluesky video is not supported yet here; use images or a link.');
      if (images.some((m) => m.bytes > 1_000_000)) warnings.push('Bluesky images over ~1 MB may be rejected; compress them first.');
      break;
    case 'pinterest': {
      const title = options.title || body.split('\n')[0];
      if (title.length > 100) errors.push(`Pinterest titles max out at 100 characters (first line or options.title is ${title.length}).`);
      if (accountId && !options.board_id && !acctMeta.board_id) errors.push('Pick a board for this Pinterest account on the Accounts page.');
      if (images.length > 1 && videos.length) errors.push('A Pinterest pin is either a video or up to 5 images.');
      if (!options.link) tips.push('Pins with a link drive clicks to your site; that is what Pinterest is best at.');
      tips.push('Vertical 2:3 images (1000×1500) get the most room in the feed.');
      break;
    }
    case 'telegram':
      if (media.length > 10) errors.push('Telegram albums hold up to 10 files.');
      if (media.length && body.length > 1024) tips.push('Captions under media are capped at 1024 characters; long text needs a separate text post.');
      break;
    case 'discord':
      if (/@everyone|@here/.test(body) && !options.allow_mentions) tips.push('@everyone and @here are sent as plain text unless options.allow_mentions is on.');
      break;
    case 'mastodon':
      if (hashtags.length === 0) tips.push('Mastodon search runs on hashtags: add 2–4 so people outside your followers can find this.');
      if (images.some((m) => !m.alt)) warnings.push('Add alt text to images; many Mastodon users filter out posts without it.');
      break;
    case 'facebook':
      if (body.length > 500) tips.push('Facebook truncates after ~480 characters; lead with the hook.');
      break;
  }

  // Generic reach advice
  const firstLine = body.split('\n')[0] || '';
  if (['instagram', 'linkedin', 'facebook', 'tiktok'].includes(platform) && firstLine.length > 125) tips.push('Only the first ~125 characters show before "more". Put the hook there.');
  const letters = body.replace(/[^A-Za-z]/g, '');
  if (letters.length > 40 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.5) warnings.push('Mostly capitals reads as shouting and can trip spam filters.');
  if (new Set(hashtags).size < hashtags.length) warnings.push('The same hashtag appears twice.');
  if (accountId && body.trim().length > 20) {
    const recent = all("SELECT t.id FROM targets t JOIN posts p ON p.id = t.post_id WHERE t.account_id = ? AND t.status = 'published' AND t.published_at > ? AND COALESCE(t.body_override, p.body) = ?",
      accountId, new Date(Date.now() - 14 * 864e5).toISOString(), body);
    if (recent.length) warnings.push('This exact text went out on this account in the last 14 days. Platforms often suppress duplicates.');
  }
  return { errors, warnings, tips, chars: chars.length === 1 ? chars[0] : chars, limit: max };
}
