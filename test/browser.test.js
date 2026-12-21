import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { home } from './helpers.js';

// Drives a fake composer page through the real Chrome driver (assist + auto) headlessly.
process.env.PRIMETIME_CHROME_HEADLESS = '1';
process.env.PRIMETIME_ASSIST_MINUTES = '0.1';
let chromeOk = true;
try { await import('playwright-core'); } catch { chromeOk = false; }
if (!fs.existsSync('/usr/bin/google-chrome') && !process.env.PRIMETIME_CHROME_PATH && process.platform === 'linux') chromeOk = false;

const PAGE = `<!doctype html><title>compose</title>
<div id="box" role="textbox" contenteditable="true" style="min-height:40px;border:1px solid"></div>
<input type="file" id="file" multiple>
<button id="post">Post</button>
<script>document.getElementById('post').onclick = () => { document.body.innerHTML = '<p id="ok">Posted: ' + document.getElementById('box').innerText + ' / files ' + document.getElementById('file').files.length + '</p>'; history.pushState({}, '', '/status/123'); };</script>`;

test('Chrome driver fills, submits and detects the post', { skip: !chromeOk && 'Chrome or playwright-core missing' }, async () => {
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); }).listen(0);
  const port = srv.address().port;
  const { RECIPES } = await import('../src/browser/recipes.js');
  const { browserDriver, browserContext } = await import('../src/browser/driver.js');
  let posted = '';
  RECIPES.fake = {
    url: () => `http://127.0.0.1:${port}/compose`,
    async fill(page, { body, files }) { await page.locator('#box').click(); await page.keyboard.insertText(body); if (files.length) await page.locator('#file').setInputFiles(files); return true; },
    async submit(page) { await page.locator('#post').click(); },
    done: async (page) => { await page.locator('#ok').waitFor({ timeout: 0 }); posted = await page.locator('#ok').innerText(); },
  };
  const img = path.join(home, 'x.gif');
  fs.writeFileSync(img, Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));
  const account = { id: 'a1', platform: 'fake', handle: 'oldport', meta: { browser_mode: 'auto' } };
  const res = await browserDriver.publish({ account, body: 'Hello from Old Port', options: {}, media: [{ path: img }] });
  assert.equal(posted, 'Posted: Hello from Old Port / files 1');
  assert.match(res.url, /status\/123/);
  // assist mode: nobody clicks → times out as "might have gone through", never silently retried
  await assert.rejects(() => browserDriver.publish({ account: { ...account, meta: { browser_mode: 'assist' } }, body: 'Waiting for a human', options: {}, media: [] }), (e) => e.ambiguous === true);
  await (await browserContext()).close();
  srv.close();
});
