import { config } from '../config.js';

// Starting priors for "when is this platform's audience scrolling", in AUDIENCE local time.
// They are deliberately coarse: the optimizer treats them as ~2 posts' worth of evidence and
// replaces them with your own results within a few weeks. Values are relative (0..1).
const H = (s) => s.trim().split(/\s+/).map(Number);
const avg = (a, b) => a.map((x, i) => +((x + b[i]) / 2).toFixed(3));

const P = {
  instagram: {
    wd: H('.15 .08 .05 .04 .04 .08 .20 .40 .55 .62 .70 .78 .80 .70 .60 .55 .58 .68 .82 .92 .95 .85 .60 .35'),
    we: H('.25 .15 .08 .05 .04 .05 .10 .20 .35 .50 .65 .72 .75 .70 .65 .62 .65 .72 .80 .88 .90 .82 .60 .40'),
  },
  facebook: {
    wd: H('.12 .06 .04 .03 .04 .10 .25 .50 .70 .82 .85 .85 .82 .72 .62 .58 .60 .65 .72 .80 .78 .65 .45 .25'),
    we: H('.20 .12 .06 .04 .04 .06 .15 .30 .50 .65 .75 .78 .76 .70 .65 .62 .62 .66 .72 .75 .72 .60 .42 .28'),
  },
  x: {
    wd: H('.15 .08 .05 .04 .05 .12 .30 .60 .80 .90 .88 .82 .85 .75 .65 .60 .65 .75 .78 .72 .65 .55 .40 .25'),
    we: H('.20 .12 .07 .05 .04 .06 .12 .25 .40 .52 .60 .62 .60 .55 .50 .48 .50 .55 .60 .62 .60 .52 .40 .28'),
  },
  linkedin: {
    wd: H('.05 .03 .02 .02 .03 .10 .35 .75 .95 .92 .82 .72 .80 .72 .60 .52 .50 .55 .45 .35 .28 .20 .12 .07'),
    we: H('.04 .02 .02 .02 .02 .04 .08 .15 .22 .28 .30 .30 .28 .25 .22 .20 .20 .20 .18 .18 .16 .12 .08 .05'),
  },
  tiktok: {
    wd: H('.35 .22 .12 .08 .06 .07 .15 .30 .40 .45 .48 .55 .62 .62 .60 .60 .65 .75 .85 .95 .98 .95 .80 .55'),
    we: H('.45 .30 .18 .10 .07 .07 .10 .20 .35 .50 .62 .70 .75 .75 .72 .70 .72 .80 .88 .95 .98 .95 .82 .62'),
  },
  youtube: {
    wd: H('.20 .12 .07 .05 .05 .07 .15 .30 .40 .45 .50 .55 .62 .68 .75 .82 .88 .92 .90 .85 .78 .65 .48 .30'),
    we: H('.25 .15 .08 .05 .05 .06 .10 .25 .45 .62 .75 .82 .85 .85 .82 .80 .80 .82 .80 .75 .70 .60 .45 .32'),
  },
  reddit: {
    wd: H('.20 .12 .08 .06 .10 .35 .70 .95 .95 .85 .72 .62 .60 .55 .50 .48 .45 .45 .48 .50 .48 .42 .35 .28'),
    we: H('.25 .15 .10 .07 .07 .15 .35 .60 .80 .88 .85 .75 .65 .58 .52 .50 .50 .50 .50 .50 .48 .42 .36 .30'),
  },
};
P.pinterest = {
  wd: H('.20 .12 .07 .05 .04 .05 .10 .20 .30 .35 .40 .45 .50 .50 .50 .52 .55 .62 .72 .85 .95 .98 .85 .50'),
  we: H('.25 .15 .08 .05 .04 .05 .10 .25 .40 .55 .65 .70 .72 .70 .68 .66 .66 .70 .78 .88 .95 .95 .82 .50'),
};
P.discord = {
  wd: H('.45 .30 .15 .08 .05 .05 .08 .15 .25 .30 .35 .40 .45 .45 .48 .52 .60 .72 .85 .95 .98 .95 .85 .65'),
  we: H('.55 .40 .25 .12 .08 .06 .08 .12 .25 .40 .55 .65 .72 .75 .78 .80 .82 .86 .92 .96 .98 .95 .85 .70'),
};
P.telegram = P.x;
P.mastodon = P.x;
P.threads = { wd: avg(P.instagram.wd, P.x.wd), we: avg(P.instagram.we, P.x.we) };
P.bluesky = P.x;

export const SPECS = {
  x: {
    name: 'X', color: '#0f1419', maxChars: () => config.xMaxChars, maxImages: 4, maxVideos: 1, mixedMedia: false,
    formats: ['text', 'image', 'video', 'thread'], signal: 'replies and bookmarks',
    weights: { likes: 1, comments: 3, shares: 3, saves: 3, clicks: 1 },
  },
  instagram: {
    name: 'Instagram', color: '#d62976', maxChars: () => 2200, requiresMedia: true, maxImages: 20, maxVideos: 20, mixedMedia: true,
    maxHashtags: 30, maxMentions: 20, linksClickable: false, apiImageMime: ['image/jpeg'],
    formats: ['image', 'carousel', 'reel', 'story'], signal: 'saves and shares',
    weights: { likes: 1, comments: 2, shares: 4, saves: 4, clicks: 1 },
  },
  facebook: {
    name: 'Facebook', color: '#1877f2', maxChars: () => 63206, maxImages: 10, maxVideos: 1, mixedMedia: false,
    formats: ['text', 'image', 'carousel', 'video', 'reel'], signal: 'shares and saves',
    weights: { likes: 1, comments: 2, shares: 4, saves: 3, clicks: 1 },
  },
  linkedin: {
    name: 'LinkedIn', color: '#0a66c2', maxChars: () => 3000, maxImages: 20, maxVideos: 1, mixedMedia: false,
    formats: ['text', 'image', 'carousel', 'video'], signal: 'comments, dwell time and saves',
    weights: { likes: 1, comments: 3, shares: 3, saves: 2, clicks: 1 },
  },
  tiktok: {
    name: 'TikTok', color: '#25C2D9', maxChars: () => 2200, requiresMedia: true, maxImages: 35, maxVideos: 1, mixedMedia: false,
    formats: ['video', 'carousel'], signal: 'shares and completion rate',
    weights: { likes: 1, comments: 2, shares: 5, saves: 3, clicks: 1 },
  },
  threads: {
    name: 'Threads', color: '#8A8F98', maxChars: () => 500, maxImages: 20, maxVideos: 20, mixedMedia: true,
    formats: ['text', 'image', 'carousel', 'video'], signal: 'replies and reposts',
    weights: { likes: 1, comments: 3, shares: 3, saves: 2, clicks: 1 },
  },
  youtube: {
    name: 'YouTube', color: '#ff0000', maxChars: () => 5000, requiresMedia: true, requiresVideo: true, maxImages: 0, maxVideos: 1,
    formats: ['short', 'video'], signal: 'watch time and retention', titleMax: 100,
    weights: { likes: 1, comments: 3, shares: 3, saves: 1, clicks: 1 },
  },
  reddit: {
    name: 'Reddit', color: '#ff4500', maxChars: () => 40000, maxImages: 0, maxVideos: 0, titleMax: 300, requiresTitle: true,
    formats: ['text', 'link'], signal: 'upvotes and comments in the first hour',
    weights: { likes: 1, comments: 2, shares: 1, saves: 1, clicks: 1 },
  },
  bluesky: {
    name: 'Bluesky', color: '#1185fe', maxChars: () => 300, maxImages: 4, maxVideos: 0, mixedMedia: false,
    formats: ['text', 'image', 'thread'], signal: 'replies and reposts', countGraphemes: true,
    weights: { likes: 1, comments: 3, shares: 3, saves: 1, clicks: 1 },
  },
  pinterest: {
    name: 'Pinterest', color: '#E60023', maxChars: () => 800, requiresMedia: true, maxImages: 5, maxVideos: 1, mixedMedia: true, titleMax: 100,
    formats: ['image', 'carousel', 'video'], signal: 'saves and outbound clicks',
    weights: { likes: 1, comments: 2, shares: 2, saves: 4, clicks: 3 },
  },
  mastodon: {
    name: 'Mastodon', color: '#6364FF', maxChars: () => 500, maxImages: 4, maxVideos: 1, mixedMedia: false,
    formats: ['text', 'image', 'video', 'thread'], signal: 'boosts and replies',
    weights: { likes: 1, comments: 3, shares: 3, saves: 1, clicks: 1 },
  },
  telegram: {
    name: 'Telegram', color: '#229ED9', maxChars: () => 4096, captionMax: 1024, maxImages: 10, maxVideos: 10, mixedMedia: true,
    formats: ['text', 'image', 'carousel', 'video'], signal: 'views and forwards', noMetrics: true,
    weights: { likes: 1, comments: 2, shares: 3, saves: 1, clicks: 1 },
  },
  discord: {
    name: 'Discord', color: '#5865F2', maxChars: () => 2000, maxImages: 10, maxVideos: 10, mixedMedia: true,
    formats: ['text', 'image', 'video'], signal: 'replies and reactions', noMetrics: true,
    weights: { likes: 1, comments: 2, shares: 2, saves: 1, clicks: 1 },
  },
};

if (process.env.PRIMETIME_MOCK) {
  SPECS.mock = { name: 'Mock', color: '#888', maxChars: () => 500, maxImages: 4, maxVideos: 1, formats: ['text', 'image'], signal: 'views', weights: { likes: 1, comments: 2, shares: 3, saves: 2, clicks: 1 } };
}

export const PLATFORMS = Object.keys(SPECS);

// Default cadence for a fresh account (posts/day). Users override per account.
export const DEFAULT_CADENCE = { x: 3, threads: 2, bluesky: 2, mastodon: 2, instagram: 1, facebook: 1, linkedin: 1, tiktok: 1, pinterest: 3, telegram: 2, discord: 1, youtube: 0.5, reddit: 0.3 };
export const DEFAULT_GAP = { x: 120, threads: 150, bluesky: 120, mastodon: 120, instagram: 300, facebook: 300, linkedin: 600, tiktok: 300, pinterest: 120, telegram: 180, discord: 360, youtube: 1440, reddit: 1440 };

/** Prior attractiveness of posting at local (dow, hour). weekend = array of dow numbers. */
export function priorScore(platform, dow, hour, weekend = [6, 0]) {
  const p = P[platform] || P.x;
  const isWe = weekend.includes(dow);
  let v = (isWe ? p.we : p.wd)[hour];
  if (!isWe) {
    // first and last day of the workweek run a little softer, especially on LinkedIn
    const workdays = [0, 1, 2, 3, 4, 5, 6].filter((d) => !weekend.includes(d));
    const firstDay = workdays.find((d) => weekend.includes((d + 6) % 7));
    const lastDay = workdays.find((d) => weekend.includes((d + 1) % 7));
    if (dow === firstDay || dow === lastDay) v *= platform === 'linkedin' ? 0.85 : 0.95;
  }
  return v;
}
