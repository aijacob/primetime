// Chrome driver: posts through your own logged-in Chrome profile, for platforms where you have no API
// access (or prefer not to). Two modes per account (account meta.browser_mode):
//   assist (default) — at the scheduled time Chrome opens the composer, fills text and media, then
//                      waits for you to review and press Post. Nothing is published without your click.
//   auto             — also presses Post. Platforms' terms often forbid automated posting from scripts;
//                      use at your own risk and keep volumes human.
import fs from 'node:fs';
import { paths } from '../config.js';
import { PlatformError, log } from '../util.js';
import { notify } from '../notify.js';
import { RECIPES, LOGIN_HINTS, CHALLENGE_SELECTORS } from './recipes.js';

let ctxPromise;

async function loadChromium() {
  for (const mod of ['playwright-core', 'playwright']) {
    try { return (await import(mod)).chromium; } catch { /* try next */ }
  }
  throw new PlatformError('The Chrome driver needs Playwright: run "npm install playwright-core" in the primetime folder.');
}

export async function browserContext() {
  if (!ctxPromise) {
    ctxPromise = (async () => {
      const chromium = await loadChromium();
      fs.mkdirSync(paths.browserProfile, { recursive: true });
      const ctx = await chromium.launchPersistentContext(paths.browserProfile, {
        channel: process.env.PRIMETIME_CHROME_CHANNEL || 'chrome', headless: !!process.env.PRIMETIME_CHROME_HEADLESS, viewport: null,
        executablePath: process.env.PRIMETIME_CHROME_PATH || undefined,
      });
      ctx.on('close', () => { ctxPromise = undefined; });
      return ctx;
    })().catch((e) => { ctxPromise = undefined; throw e; });
  }
  return ctxPromise;
}

async function blocked(page) {
  if (LOGIN_HINTS.some((re) => re.test(page.url()))) return 'login';
  for (const s of CHALLENGE_SELECTORS) if (await page.locator(s).first().isVisible({ timeout: 200 }).catch(() => false)) return 'challenge';
  return null;
}

export async function openLogin(platform) {
  const r = RECIPES[platform];
  if (!r) throw new Error(`No Chrome recipe for ${platform}`);
  const ctx = await browserContext();
  const page = await ctx.newPage();
  await page.goto(r.home);
  return page;
}

export const browserDriver = {
  async publish({ account, body, options, media }) {
    const r = RECIPES[account.platform];
    if (!r) throw new PlatformError(`No Chrome recipe for ${account.platform}`);
    const mode = r.submit && account.meta?.browser_mode === 'auto' ? 'auto' : 'assist';
    const files = media.map((m) => m.path);
    const ctx = await browserContext();
    const page = await ctx.newPage();
    try {
      await page.goto(r.url({ ...options, _hasMedia: files.length > 0 }), { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(2500);
      const b = await blocked(page);
      if (b === 'login') throw new PlatformError(`Chrome is not logged in to ${account.platform}. Run "primetime browser login ${account.platform}" and sign in once.`, { attention: true });
      if (b === 'challenge') throw new PlatformError(`${account.platform} is showing a verification check. Complete it yourself in the Chrome window, then retry the post.`, { attention: true });

      let filled = false;
      try { filled = await r.fill(page, { body, files, options }); } catch (e) { log('warn', `chrome fill ${account.platform}: ${e.message}`); }
      let effective = mode;
      if (!filled) effective = 'assist';

      if (effective === 'auto') {
        try { await r.submit(page); }
        catch (e) { log('warn', `chrome submit ${account.platform}: ${e.message}`); effective = 'assist'; }
      }
      if (effective === 'assist') {
        await page.bringToFront();
        notify('browser.assist', `${account.platform}:${account.handle} is ready in Chrome${filled ? '' : ' (fill in what is missing)'}. Review it and press Post.`, { account_id: account.id });
      }
      const minutes = effective === 'assist' ? Number(process.env.PRIMETIME_ASSIST_MINUTES || 30) : 10;
      let timer;
      const closed = new Promise((_, rej) => page.once('close', () => rej(new PlatformError('The Chrome tab was closed before a post was detected.', { ambiguous: true }))));
      const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new PlatformError(`No post detected within ${minutes} minutes.`, { ambiguous: true })), minutes * 60e3); });
      const done = Promise.resolve().then(() => r.done(page));
      closed.catch(() => {}); timeout.catch(() => {}); done.catch(() => {});
      try { await Promise.race([done, closed, timeout]); }
      finally { clearTimeout(timer); }
      await page.waitForTimeout(1500);
      const url = page.url();
      return { externalId: null, url: /status\/|\/p\/|\/reel\/|\/comments\/|feed\/update/.test(url) ? url : null, extra: { via: 'chrome', mode: effective } };
    } finally {
      setTimeout(() => page.close().catch(() => {}), 3000);
    }
  },
};
