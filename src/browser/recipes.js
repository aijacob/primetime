// Chrome "recipes": how to open each platform's composer and fill it in.
// Sites change their markup often, so every step is best-effort and selectors live here in one place.
// If a step fails, the driver falls back to assist mode: you finish the post by hand in the open window.

const first = async (page, selectors, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const s of selectors) {
      const loc = typeof s === 'function' ? s(page) : page.locator(s);
      try { if (await loc.first().isVisible({ timeout: 300 })) return loc.first(); } catch { /* next */ }
    }
    await page.waitForTimeout(400);
  }
  return null;
};

async function typeInto(page, loc, text) {
  await loc.click();
  await page.keyboard.insertText(text);
}

async function attach(page, inputSelectors, files) {
  if (!files.length) return true;
  for (const s of inputSelectors) {
    const loc = page.locator(s).first();
    try { await loc.setInputFiles(files, { timeout: 8000 }); return true; } catch { /* next */ }
  }
  return false;
}

import { splitThread } from '../util.js';

export const RECIPES = {
  x: {
    home: 'https://x.com/home',
    url: () => 'https://x.com/compose/post',
    async fill(page, { body, files }) {
      const box = await first(page, ['[data-testid="tweetTextarea_0"]', 'div[role="textbox"][contenteditable="true"]']);
      if (!box) return false;
      await typeInto(page, box, splitThread(body)[0]);
      return attach(page, ['input[data-testid="fileInput"]', 'input[type="file"]'], files);
    },
    async submit(page) {
      const b = await first(page, ['[data-testid="tweetButton"]', '[data-testid="tweetButtonInline"]'], 60000);
      await page.waitForFunction((el) => !el.getAttribute('aria-disabled') || el.getAttribute('aria-disabled') === 'false', await b.elementHandle(), { timeout: 120000 });
      await b.click();
    },
    done: (page) => page.locator('[data-testid="tweetTextarea_0"]').first().waitFor({ state: 'detached', timeout: 0 }),
  },

  linkedin: {
    home: 'https://www.linkedin.com/feed/',
    url: () => 'https://www.linkedin.com/feed/?shareActive=true',
    async fill(page, { body, files }) {
      const box = await first(page, ['.ql-editor[contenteditable="true"]', 'div[role="textbox"][contenteditable="true"]'], 20000);
      if (!box) return false;
      await typeInto(page, box, body);
      if (files.length) {
        const btn = await first(page, ['button[aria-label*="Add media"]', 'button[aria-label*="photo"]', 'button[aria-label*="Add a photo"]'], 5000);
        if (btn) { const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null), btn.click()]); if (chooser) await chooser.setFiles(files); else await attach(page, ['input[type="file"]'], files); }
        const next = await first(page, [(p) => p.getByRole('button', { name: /^(Next|Done)$/ })], 60000);
        if (next) await next.click();
      }
      return true;
    },
    async submit(page) {
      const b = await first(page, [(p) => p.getByRole('button', { name: /^Post$/ }), 'button.share-actions__primary-action'], 60000);
      await b.click();
    },
    done: (page) => page.locator('.ql-editor[contenteditable="true"]').first().waitFor({ state: 'detached', timeout: 0 }),
  },

  instagram: {
    home: 'https://www.instagram.com/',
    url: () => 'https://www.instagram.com/',
    async fill(page, { body, files }) {
      const create = await first(page, ['svg[aria-label="New post"]', (p) => p.getByRole('link', { name: /New post|Create/ })], 20000);
      if (!create) return false;
      await create.click();
      const postItem = await first(page, [(p) => p.getByRole('link', { name: /^Post$/ }), (p) => p.getByText('Post', { exact: true })], 4000);
      if (postItem) await postItem.click().catch(() => {});
      if (!(await attach(page, ['input[type="file"][accept*="image"]', 'input[type="file"]'], files))) return false;
      for (let i = 0; i < 2; i++) {
        const next = await first(page, [(p) => p.getByRole('button', { name: 'Next' }), (p) => p.getByText('Next', { exact: true })], 30000);
        if (!next) return false;
        await next.click();
        await page.waitForTimeout(1200);
      }
      const cap = await first(page, ['div[aria-label="Write a caption..."]', 'div[role="textbox"][contenteditable="true"]'], 15000);
      if (!cap) return false;
      await typeInto(page, cap, body);
      return true;
    },
    async submit(page) {
      const b = await first(page, [(p) => p.getByRole('button', { name: 'Share' }), (p) => p.getByText('Share', { exact: true })], 30000);
      await b.click();
    },
    done: (page) => page.getByText(/post has been shared|Post shared|Your reel has been shared/i).first().waitFor({ timeout: 0 }),
  },

  tiktok: {
    home: 'https://www.tiktok.com/',
    url: () => 'https://www.tiktok.com/tiktokstudio/upload',
    async fill(page, { body, files }) {
      if (!(await attach(page, ['input[type="file"][accept*="video"]', 'input[type="file"]'], files))) return false;
      const box = await first(page, ['.public-DraftEditor-content', 'div[contenteditable="true"]'], 60000);
      if (!box) return false;
      await box.click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(body);
      return true;
    },
    async submit(page) {
      const b = await first(page, ['button[data-e2e="post_video_button"]', (p) => p.getByRole('button', { name: /^Post$/ })], 30000);
      await page.waitForFunction((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true', await b.elementHandle(), { timeout: 15 * 60e3 });
      await b.click();
    },
    done: (page) => Promise.race([page.waitForURL(/tiktokstudio\/content|\/manage/, { timeout: 0 }), page.getByText(/video (has been|is being) (uploaded|posted)|Your video has been/i).first().waitFor({ timeout: 0 })]),
  },

  reddit: {
    home: 'https://www.reddit.com/',
    url: (o) => `https://www.reddit.com/r/${String(o.subreddit || '').replace(/^\/?r\//i, '')}/submit${o._hasMedia ? '?type=IMAGE' : ''}`,
    async fill(page, { body, files, options }) {
      const title = await first(page, ['textarea[name="title"]', 'faceplate-textarea-input[name="title"] textarea', (p) => p.getByRole('textbox', { name: /Title/ })], 20000);
      if (!title) return false;
      await typeInto(page, title, options.title || '');
      if (files.length) return attach(page, ['input[type="file"]'], files);
      if (body) {
        const box = await first(page, ['div[contenteditable="true"][name="body"]', 'shreddit-composer div[contenteditable="true"]', 'div[contenteditable="true"]'], 10000);
        if (box) await typeInto(page, box, body);
      }
      return true;
    },
    async submit(page) {
      const b = await first(page, ['#inner-post-submit-button', (p) => p.getByRole('button', { name: /^Post$/ })], 30000);
      await b.click();
    },
    done: (page) => page.waitForURL(/\/comments\//, { timeout: 0 }),
  },

  // Assist-only: primetime opens the composer and fills what it can; you press Post.
  facebook: {
    home: 'https://www.facebook.com/',
    url: () => 'https://business.facebook.com/latest/composer',
    async fill(page, { body, files }) {
      const box = await first(page, ['div[role="textbox"][contenteditable="true"]', 'div[contenteditable="true"]'], 30000);
      if (box) await typeInto(page, box, body);
      if (files.length) await attach(page, ['input[type="file"]'], files);
      return !!box;
    },
    done: (page) => page.getByText(/(post|reel) (was )?(published|scheduled|shared)/i).first().waitFor({ timeout: 0 }),
  },
  threads: {
    home: 'https://www.threads.com/',
    url: () => 'https://www.threads.com/',
    async fill(page, { body, files }) {
      const open = await first(page, [(p) => p.getByRole('button', { name: /What's new|Create/ }), (p) => p.getByText(/What's new\?/)], 15000);
      if (open) await open.click();
      const box = await first(page, ['div[role="textbox"][contenteditable="true"]'], 15000);
      if (box) await typeInto(page, box, splitThread(body)[0]);
      if (files.length) await attach(page, ['input[type="file"]'], files);
      return !!box;
    },
    done: (page) => page.getByText(/^Posted$/).first().waitFor({ timeout: 0 }),
  },
  youtube: {
    home: 'https://studio.youtube.com/',
    url: () => 'https://www.youtube.com/upload',
    async fill(page, { body, files, options }) {
      if (!(await attach(page, ['input[type="file"]'], files.slice(0, 1)))) return false;
      const title = await first(page, ['#title-textarea #textbox', '#textbox'], 60000);
      if (title) { await title.click(); await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A'); await page.keyboard.insertText((options.title || body.split('\n')[0]).slice(0, 100)); }
      return !!title;
    },
    done: (page) => page.getByText(/Video (published|uploaded)|Checks complete/i).first().waitFor({ timeout: 0 }),
  },
  bluesky: {
    home: 'https://bsky.app/',
    url: () => 'https://bsky.app/intent/compose',
    async fill(page, { body, files }) {
      const box = await first(page, ['div[role="textbox"][contenteditable="true"]', '.ProseMirror'], 20000);
      if (box) await typeInto(page, box, body);
      if (files.length) await attach(page, ['input[type="file"]'], files);
      return !!box;
    },
    async submit(page) {
      const b = await first(page, [(p) => p.getByRole('button', { name: /^Post$/ }), '[data-testid="composerPublishBtn"]'], 30000);
      await b.click();
    },
    done: (page) => page.locator('.ProseMirror').first().waitFor({ state: 'detached', timeout: 0 }),
  },
};

// Pages that mean "you are not logged in" or "prove you're human". primetime never tries to get past
// a challenge; it stops and asks you to deal with it in the window.
export const LOGIN_HINTS = [/\/login/, /\/accounts\/login/, /\/i\/flow\/login/, /\/checkpoint/, /\/uas\/login/, /signin/];
export const CHALLENGE_SELECTORS = ['iframe[src*="captcha"]', 'iframe[title*="challenge" i]', 'iframe[src*="arkoselabs"]', '#captcha', '[id*="captcha" i]'];
