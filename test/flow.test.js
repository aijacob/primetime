import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { manualConnect } from '../src/connect.js';
import * as svc from '../src/service.js';
import { Worker } from '../src/worker.js';
import { all, get, run } from '../src/db.js';
import { bestTimes, assignQueued, invalidateModels, slotModel } from '../src/optimizer.js';
import { accountInsights } from '../src/analytics.js';
import { updateAccount, getAccount } from '../src/accounts.js';
import { zonedParts } from '../src/time.js';
import { published } from '../src/platforms/mock.js';

const [acct] = await manualConnect('mock', { name: 'oldport' });
const worker = new Worker({ browser: false });

test('publish now goes out once, with metrics jobs', async () => {
  const p = await svc.createPost({ text: 'Hello from Old Port', platforms: ['mock'], when: 'now' });
  await worker.tick();
  const t = get('SELECT * FROM targets WHERE post_id = ?', p.id);
  assert.equal(t.status, 'published');
  assert.match(t.external_url, /example\.test/);
  assert.equal(all('SELECT * FROM metric_jobs WHERE target_id = ?', t.id).length, 4);
  await worker.tick();
  assert.equal(published.filter((x) => x.target === t.id).length, 1, 'never double-posts');
});

test('retryable errors back off; ambiguous ones wait for a human; hard ones fail', async () => {
  const a = await svc.createPost({ text: 'FAIL_RETRY now', platforms: ['mock'], when: 'now' });
  const b = await svc.createPost({ text: 'FAIL_AMBIGUOUS now', platforms: ['mock'], when: 'now' });
  const c = await svc.createPost({ text: 'FAIL_HARD now', platforms: ['mock'], when: 'now' });
  await worker.tick();
  const ta = get('SELECT * FROM targets WHERE post_id = ?', a.id);
  assert.equal(ta.status, 'scheduled');
  assert.equal(ta.attempts, 1);
  assert.ok(new Date(ta.scheduled_at) > new Date(Date.now() + 4 * 60e3));
  assert.equal(get('SELECT status FROM targets WHERE post_id = ?', b.id).status, 'needs_attention');
  assert.equal(get('SELECT status FROM targets WHERE post_id = ?', c.id).status, 'failed');
  const tb = get('SELECT id FROM targets WHERE post_id = ?', b.id).id;
  svc.markPublished(tb, { url: 'https://example.test/manual' });
  assert.equal(get('SELECT status FROM targets WHERE id = ?', tb).status, 'published');
  svc.cancel(a.id);
});

test('lint errors block creation with a readable message', async () => {
  await assert.rejects(() => svc.createPost({ text: 'x'.repeat(600), platforms: ['mock'] }), /500/);
});

test('queue respects cadence and minimum gap over a long run', async () => {
  updateAccount(acct.id, { cadence_per_day: 2, min_gap_minutes: 240, active_hours: '8-22' });
  for (let i = 0; i < 30; i++) await svc.createPost({ text: `Queued post ${i}`, platforms: ['mock'] });
  const rows = all("SELECT scheduled_at FROM targets t JOIN posts p ON p.id = t.post_id WHERE t.status = 'scheduled' AND p.body LIKE 'Queued post%' ORDER BY scheduled_at").map((r) => new Date(r.scheduled_at));
  assert.equal(rows.length, 30, 'every queued post got a slot');
  const perDay = {};
  for (const d of rows) {
    const p = zonedParts(d, 'Asia/Dubai');
    assert.ok(p.hour >= 8 && p.hour < 22, `inside active hours (${p.hour})`);
    const k = `${p.year}-${p.month}-${p.day}`;
    perDay[k] = (perDay[k] || 0) + 1;
  }
  assert.ok(Math.max(...Object.values(perDay)) <= 2, 'at most 2 per day');
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i] - rows[i - 1] >= 240 * 60e3, 'gap respected');
  const lastDay = Object.keys(perDay).length;
  assert.ok(lastDay >= 15 && lastDay <= 17, `about 15 days of runway (${lastDay})`);
  // FIFO order preserved
  const bodies = all("SELECT p.body FROM targets t JOIN posts p ON p.id = t.post_id WHERE t.status = 'scheduled' AND p.body LIKE 'Queued post%' ORDER BY t.scheduled_at").map((r) => r.body);
  assert.equal(bodies[0], 'Queued post 0');
  assert.equal(bodies[29], 'Queued post 29');
});

test('optimizer learns a real pattern from results', async () => {
  // Evening posts (19–21 Dubai) do 4x the views of morning ones.
  for (let i = 0; i < 36; i++) {
    const p = await svc.createPost({ text: `history ${i}`, platforms: ['mock'], when: '+400d', force: true });
    const tid = p.targets[0].id;
    const localHour = [9, 10, 11, 14, 19, 20][i % 6];
    const d = new Date(Date.UTC(2026, 10, 1 + i, localHour - 4, 15));
    run("UPDATE targets SET status = 'published', published_at = ?, external_id = ? WHERE id = ?", d.toISOString(), 'h' + i, tid);
    const views = localHour >= 19 ? 4000 : 1000;
    run("INSERT INTO metrics(target_id, collected_at, age_hours, views, likes, source) VALUES(?,?,?,?,?, 'api')", tid, new Date().toISOString(), 48, views, views / 50);
  }
  invalidateModels();
  const model = slotModel(getAccount(acct.id));
  const evening = model.estimate(3, 20).mean, morning = model.estimate(3, 10).mean;
  assert.ok(evening - morning > 0.5, `evening ${evening.toFixed(2)} should beat morning ${morning.toFixed(2)}`);
  const best = bestTimes(getAccount(acct.id), { count: 3, respectBusy: false });
  for (const b of best) {
    const h = zonedParts(new Date(b.at), 'Asia/Dubai').hour;
    assert.ok(h >= 18 && h <= 21, `best slot at ${h}:00 should be in the evening`);
  }
  const ins = await accountInsights(acct.id);
  assert.ok(ins.measured_posts >= 36);
  assert.ok(ins.recommendations.length >= 2);
});

test('approval flow parks posts until approved', async () => {
  const p = await svc.createPost({ text: 'Needs a look', platforms: ['mock'], approval: 'required', when: 'best' });
  assert.equal(p.targets[0].status, 'pending_approval');
  svc.approve([p.id]);
  const t = get('SELECT * FROM targets WHERE post_id = ?', p.id);
  assert.equal(t.status, 'scheduled');
  assert.ok(t.scheduled_at);
});

test('CSV import with fixed dates and queue rows', async () => {
  const csv = `date,time,platforms,text\n2027-01-05,19:30,mock,"Fixed, with comma"\n,,mock,Queue me\n,,nope,Bad platform`;
  const r = await svc.importCsv(csv);
  assert.equal(r.imported, 2);
  assert.equal(r.failed, 1);
  const fixed = r.results[0].targets[0];
  assert.equal(fixed.scheduled_at, '2027-01-05T15:30:00.000Z');
});

test('stale posts are re-slotted instead of going out late', async () => {
  const p = await svc.createPost({ text: 'late one', platforms: ['mock'], when: 'queue' });
  const tid = p.targets[0].id;
  run("UPDATE targets SET scheduled_at = ?, slot_source = 'optimizer' WHERE id = ?", new Date(Date.now() - 10 * 36e5).toISOString(), tid);
  await worker.tick();
  const t = get('SELECT * FROM targets WHERE id = ?', tid);
  assert.equal(t.status, 'scheduled');
  assert.ok(new Date(t.scheduled_at) > new Date());
  assert.equal(published.filter((x) => x.target === tid).length, 0);
});
