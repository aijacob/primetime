import { facebook, instagram, oauth as metaOauth } from './meta.js';
import threads from './threads.js';
import x from './x.js';
import linkedin from './linkedin.js';
import tiktok from './tiktok.js';
import youtube from './youtube.js';
import reddit from './reddit.js';
import bluesky from './bluesky.js';
import pinterest from './pinterest.js';
import telegram from './telegram.js';
import discord from './discord.js';
import mastodon from './mastodon.js';
import mock from './mock.js';

export const drivers = { facebook, instagram, threads, x, linkedin, tiktok, youtube, pinterest, reddit, bluesky, mastodon, telegram, discord };
if (process.env.PRIMETIME_MOCK) drivers.mock = mock;

// OAuth "providers": one Facebook Login connects both Facebook Pages and Instagram.
export const providers = {
  meta: { oauth: metaOauth, platforms: ['facebook', 'instagram'] },
  threads: { oauth: threads.oauth, platforms: ['threads'] },
  x: { oauth: x.oauth, platforms: ['x'] },
  linkedin: { oauth: linkedin.oauth, platforms: ['linkedin'] },
  tiktok: { oauth: tiktok.oauth, platforms: ['tiktok'] },
  youtube: { oauth: youtube.oauth, platforms: ['youtube'] },
  pinterest: { oauth: pinterest.oauth, platforms: ['pinterest'] },
  reddit: { oauth: reddit.oauth, platforms: ['reddit'] },
};

export function providerFor(platform) {
  return Object.entries(providers).find(([, p]) => p.platforms.includes(platform))?.[0] || null;
}

export function driverFor(platform) {
  const d = drivers[platform];
  if (!d) throw new Error(`Unknown platform: ${platform}`);
  return d;
}
