// What v0.3 adds: autopilot, feeds, reports, link tags, quiet days, pause, drafts, brands, evergreen versions.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ANTHROPIC_API_KEY = 'sk-test';
const { ensureDefaultProject, createProject, updateProject, deleteProject, getProject, upsertAccount, updateAccount, listAccounts } = await import('../src/accounts.js');
const { all, get, run } = await import('../src/db.js');
const svc = await import('../src/service.js');
const auth = await import('../src/auth.js');
const pilot = await import('../src/autopilot.js');
const feeds = await import('../src/feeds.js');
const { tagLinks, domainList } = await import('../src/links.js');
const { buildReport, reportHtml, exportCsv, digest } = await import('../src/report.js');
const { recordMetrics, recordFollowers, growth } = await import('../src/analytics.js');
const { Worker } = await import('../src/worker.js');
const { published } = await import('../src/platforms/mock.js');
const { localDate } = await import('../src/time.js');
const { handleMcp } = await import('../src/mcp.js');
const { lintPost } = await import('../src/lint.js');
const { drivers } = await import('../src/platforms/index.js');

const brand = ensureDefaultProject();
updateProject(brand.id, { name: 'Old Port', timezone: 'Asia/Dubai' });
const mk = (pid, handle, platform = 'mock') => upsertAccount(pid, { platform, external_id: platform + handle, handle, display_name: handle, credentials: { token: 'x', access_token: 'x' } });
const main = mk(brand.id, 'oldport');
updateAccount(main.id, { cadence_per_day: 1 });
const owner = auth.createUser({ email: 'owner@oldport.ae', name: 'Owner', password: 'Harbour-lights-2027', role: 'owner' });
const viewer = auth.createUser({ email: 'v@oldport.ae', name: 'Viewer', password: 'Lookout-pass-2027', role: 'viewer' });
const worker = new Worker({ browser: false });
const DAY = 864e5;

// One fetch stub for the AI and for the public addresses the feeds read.
const realFetch = globalThis.fetch;
const pages = {}; let ai = () => '{}'; const asked = [];
globalThis.fetch = async (url, init) => {
  const u = String(url?.url || url);
  if (u.includes('anthropic')) { const body = JSON.parse(init.body); asked.push(body); return new Response(JSON.stringify({ content: [{ type: 'text', text: ai(body) }] }), { status: 200, headers: { 'content-type': 'application/json' } }); }
  if (pages[u]) return new Response(pages[u], { status: 200, headers: { 'content-type': 'application/xml' } });
  return new Response('not found', { status: 404 });
};
test.after(() => { globalThis.fetch = realFetch; });

test('autopilot: pillars are shared out, drafts wait for approval, a full queue asks for nothing', async () => {
  assert.throws(() => pilot.setAutopilot(brand.id, { enabled: true }), /pillar/);
  assert.throws(() => pilot.setAutopilot(brand.id, { pillars: [{ name: 'A' }, { name: 'a' }] }), /same name/);
  pilot.setAutopilot(brand.id, { days_ahead: 4, accounts: [main.id, 'acc_of_nobody'], enabled: true, pillars: [{ name: 'Lessons', notes: 'Positioning before design', share: 2 }, { name: 'Studio', notes: 'A rebrand takes 21 days', share: 1 }] });
  assert.deepEqual(getProject(brand.id).autopilot.accounts, [main.id], 'accounts of other brands are dropped');
  assert.deepEqual(pilot.spreadPillars(pilot.autopilotStatus(brand.id).pillars, 6).map((p) => p.name).sort(), ['Lessons', 'Lessons', 'Lessons', 'Lessons', 'Studio', 'Studio']);
  ai = () => JSON.stringify({ posts: ['Lessons', 'Lessons', 'Studio', 'Lessons'].map((pillar, i) => ({ pillar, variants: { mock: `Planned post ${i} \u2014 about ${pillar}` } })) });
  const r = await pilot.fillProject(brand.id);
  assert.equal(r.created, 4);
  const rows = all("SELECT t.status, p.body, p.pillar FROM targets t JOIN posts p ON p.id = t.post_id WHERE p.source = 'autopilot'");
  assert.ok(rows.every((x) => x.status === 'pending_approval'), 'nothing goes out unseen');
  assert.ok(rows.every((x) => !x.body.includes('\u2014')), 'em dashes are taken out');
  assert.match(JSON.stringify(asked.at(-1)), /Positioning before design/);
  const again = await pilot.fillProject(brand.id);
  assert.equal(again.created, 0); assert.match(again.message, /covered/);
  pilot.setAutopilot(brand.id, { enabled: false });
  for (const p of all("SELECT id FROM posts WHERE source = 'autopilot'")) svc.deletePost(p.id);
});

const rss = (n) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Old Port Journal</title>${Array.from({ length: n }, (_, i) => `<item><title>Article ${n - i} &amp; more</title><link>http://93.184.215.14/a${n - i}/</link><guid>id-${n - i}</guid><description><![CDATA[<p>Body of article ${n - i}</p>]]></description></item>`).join('')}</channel></rss>`;
test('blog feed: old articles are left alone, a new one becomes a draft for approval', async () => {
  ai = () => { throw new Error('no AI today'); };
  const url = 'http://93.184.215.14/feed/';
  pages[url] = rss(2);
  const f = await feeds.addFeed({ project_id: brand.id, kind: 'rss', config: { url, accounts: [main.id] } });
  assert.equal(f.config.title, 'Old Port Journal');
  await feeds.pollFeeds();
  assert.equal(get("SELECT COUNT(*) n FROM posts WHERE source = 'rss'").n, 0);
  pages[url] = rss(3);
  await feeds.pollFeeds(); await feeds.pollFeeds();
  const rows = all("SELECT p.body, t.status FROM posts p JOIN targets t ON t.post_id = p.id WHERE p.source = 'rss'");
  assert.deepEqual(rows.map((r) => [r.body, r.status]), [['Article 3 & more\n\nhttp://93.184.215.14/a3/', 'pending_approval']]);
  await assert.rejects(feeds.addFeed({ project_id: brand.id, kind: 'rss', config: { url: 'http://127.0.0.1/feed', accounts: [main.id] } }), /private or local/);
  feeds.removeFeed(f.id);
  const atom = feeds.parseFeed('<feed><title>T</title><entry><title>Hi</title><link rel="alternate" href="/x"/><id>1</id><summary>s</summary></entry></feed>', 'https://oldport.ae/');
  assert.equal(atom.items[0].link, 'https://oldport.ae/x');
});

test('links to your own site get campaign tags when a post goes out, others are untouched', async () => {
  const ctx = { domains: domainList('https://www.oldport.ae/, gaatly.com'), platform: 'x', campaign: 'Eid Launch!' };
  assert.equal(tagLinks('See https://oldport.ae/work?a=1. And https://example.com/x', ctx), 'See https://oldport.ae/work?a=1&utm_source=x&utm_medium=social&utm_campaign=eid-launch. And https://example.com/x');
  assert.equal(tagLinks('https://notoldport.ae/', ctx), 'https://notoldport.ae/');
  assert.equal(tagLinks('https://oldport.ae/?utm_source=mail', ctx), 'https://oldport.ae/?utm_source=mail');
  updateProject(brand.id, { utm_domains: 'oldport.ae' });
  const p = await svc.createPost({ text: 'Read https://oldport.ae/tagged', accounts: [main.id], when: 'now', campaign: 'Journal' });
  await worker.tick();
  assert.equal(get('SELECT status FROM targets WHERE post_id = ?', p.id).status, 'published');
  assert.match(published.at(-1).body, /tagged\?utm_source=mock&utm_medium=social&utm_campaign=journal/);
});

test('pause stops everything until it is resumed, and only admins can do it', async () => {
  assert.throws(() => svc.setPaused(true, { actor: auth.getUser(viewer.id) }), /admin/i);
  svc.setPaused(true, { actor: auth.getUser(owner.id), reason: 'news' });
  const n = published.length;
  const p = await svc.createPost({ text: 'Held by the pause', accounts: [main.id], when: 'now', force: true });
  await worker.tick();
  assert.equal(published.length, n);
  svc.setPaused(false);
  await worker.tick();
  assert.equal(get('SELECT status FROM targets WHERE post_id = ?', p.id).status, 'published');
});

test('quiet days: queued posts move away, a manual time there is refused', async () => {
  const p = await svc.createPost({ text: 'Will be moved', accounts: [main.id], when: 'queue' });
  const day = localDate(new Date(p.targets[0].scheduled_at), 'Asia/Dubai');
  updateProject(brand.id, { quiet_dates: [{ from: day, to: day, reason: 'Eid' }] });
  assert.equal(svc.applyQuietDates(brand.id).moved, 1);
  const after = get('SELECT * FROM targets WHERE post_id = ?', p.id);
  assert.equal(after.status, 'scheduled'); assert.notEqual(localDate(new Date(after.scheduled_at), 'Asia/Dubai'), day);
  await assert.rejects(svc.createPost({ text: 'By hand', accounts: [main.id], when: `${day} 23:30` }), /Eid|quiet/i);
  assert.throws(() => updateProject(brand.id, { quiet_dates: [{ from: '2027-13-40' }] }));
  updateProject(brand.id, { quiet_dates: [] }); svc.deletePost(p.id);
});

test('evergreen posts rotate through their alternate versions', async () => {
  const p = await svc.createPost({ text: 'Version one', variants: ['Version two', 'Version three'], accounts: [main.id], when: 'now', evergreen: true, recycle_after_days: 30 });
  await worker.tick();
  const seen = ['Version one']; let pid = p.id;
  for (let i = 0; i < 3; i++) {
    run("UPDATE targets SET status = 'published', published_at = ? WHERE post_id = ?", new Date(Date.now() - 31 * DAY).toISOString(), pid);
    svc.recycleEvergreen();
    const next = get('SELECT id, body FROM posts WHERE notes = ?', `recycled from ${pid}`);
    seen.push(next.body); pid = next.id;
  }
  assert.deepEqual(seen, ['Version one', 'Version two', 'Version three', 'Version one']);
  svc.deletePost(pid);
});

test('report, CSV and digest: right totals, one brand at a time, safe in Excel and HTML', async () => {
  const other = createProject({ name: 'Gaatly', timezone: 'Asia/Dubai' });
  const theirs = mk(other.id, 'gaatly');
  const put = async (a, text, daysAgo, views) => {
    const p = await svc.createPost({ text, accounts: [a.id], when: 'queue', force: true, pillar: 'Lessons' });
    const t = p.targets[0].id, at = new Date(Date.now() - daysAgo * DAY).toISOString();
    run("UPDATE targets SET status = 'published', published_at = ?, scheduled_at = ? WHERE id = ?", at, at, t);
    recordMetrics(t, { views, likes: 10, comments: 1, shares: 0 });
  };
  run("DELETE FROM targets"); // only what this test makes
  await put(main, '=HYPERLINK("http://bad")', 3, 1000); await put(main, 'Second <script>alert(1)</script>', 5, 500); await put(main, 'Older', 40, 750); await put(theirs, 'Not yours', 2, 9999);
  const r = buildReport({ project_id: brand.id, days: 30 });
  assert.equal(r.totals.posts, 2); assert.equal(r.totals.views, 1500); assert.equal(r.previous.views, 750);
  const html = reportHtml(r);
  assert.match(html, /1,500 views/); assert.match(html, /100% more/); assert.ok(!html.includes('<script>alert')); assert.ok(!html.includes('Not yours'));
  const csv = exportCsv({ project_id: brand.id });
  assert.ok(csv.startsWith('\ufeff')); assert.match(csv, /"'=HYPERLINK/); assert.ok(!csv.includes('Not yours'));
  assert.match(digest(), /Old Port[\s\S]*Gaatly/);
  assert.throws(() => deleteProject(other.id), /account/i);
  updateAccount(theirs.id, { project_id: brand.id });
  deleteProject(other.id);
  assert.equal(getProject(other.id), null); assert.equal(listAccounts({ project_id: brand.id }).length, 2);
});

test('follower history keeps one number a day and reports the change', () => {
  run('DELETE FROM account_stats');
  const old = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10);
  run('INSERT INTO account_stats(account_id, day, followers) VALUES(?,?,?)', main.id, old, 900);
  recordFollowers(main.id, 1000, 'Asia/Dubai'); recordFollowers(main.id, 1010, 'Asia/Dubai');
  const g = growth({ account_id: main.id, days: 30 })[0];
  assert.equal(g.followers, 1010); assert.equal(g.change, 110); assert.equal(g.series.length, 2);
});

test('drafts: saved, updated, and closed to viewers', () => {
  const actor = auth.getUser(owner.id);
  const d = svc.saveDraft({ project_id: brand.id, data: { text: 'half an idea' }, actor });
  svc.saveDraft({ id: d.id, project_id: brand.id, data: { text: 'a whole idea' }, actor });
  const list = svc.listDrafts({ project_id: brand.id });
  assert.equal(list.length, 1); assert.equal(list[0].data.text, 'a whole idea'); assert.equal(list[0].author, 'Owner');
  assert.throws(() => svc.saveDraft({ data: {}, actor: auth.getUser(viewer.id) }));
  svc.deleteDraft(d.id, { actor }); assert.equal(svc.listDrafts().length, 0);
});

test('threads: refused through Chrome, and an interrupted Bluesky thread carries on where it stopped', async () => {
  const chrome = mk(brand.id, 'viachrome', 'x'); run("UPDATE accounts SET driver = 'browser' WHERE id = ?", chrome.id);
  assert.match(lintPost({ platform: 'x', body: 'One\n---\nTwo', accountId: chrome.id }).errors.join(), /thread/);
  assert.equal(lintPost({ platform: 'x', body: 'One\n---\nTwo' }).errors.length, 0);
  const sent = []; let fail = true; const stub = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes('createRecord')) return new Response(JSON.stringify({ accessJwt: 'a', refreshJwt: 'r', did: 'did:plc:1', handle: 'oldport' }), { status: 200, headers: { 'content-type': 'application/json' } });
    const rec = JSON.parse(init.body).record;
    if (rec.text === 'Two' && fail) { fail = false; return new Response('{"message":"slow down"}', { status: 429, headers: { 'content-type': 'application/json' } }); }
    sent.push(rec); return new Response(JSON.stringify({ uri: `at://did:plc:1/app.bsky.feed.post/${sent.length}`, cid: `c${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    let chain = []; const progress = () => ({ done: chain, save: (d) => { chain = [...d]; } });
    const go = () => drivers.bluesky.publish({ creds: { identifier: 'oldport', app_password: 'x' }, body: 'One\n---\nTwo\n---\nThree', media: [], options: {}, target: { id: 't' }, progress: progress() });
    await go().catch(() => {});
    if (sent.length < 3) await go();
    assert.deepEqual(sent.map((r) => r.text), ['One', 'Two', 'Three'], 'no part goes out twice');
    assert.equal(sent[2].reply.root.uri, 'at://did:plc:1/app.bsky.feed.post/1'); assert.equal(sent[2].reply.parent.uri, 'at://did:plc:1/app.bsky.feed.post/2');
  } finally { globalThis.fetch = stub; }
});

test('MCP: Claude can plan from the pillars, and viewers cannot change them', async () => {
  const as = async (user, name, args) => (await handleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { user, scope: user.role === 'viewer' ? 'read' : 'write' })).result;
  const plan = await as(auth.getUser(owner.id), 'content_plan', {});
  assert.match(plan.content[0].text, /Positioning before design/);
  assert.equal((await as(auth.getUser(viewer.id), 'set_pillars', { pillars: [] })).isError, true);
  assert.ok(!(await as(auth.getUser(owner.id), 'performance_report', { days: 30 })).isError);
  assert.ok(!(await as(auth.getUser(owner.id), 'account_growth', {})).isError);
});
