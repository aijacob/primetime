import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { zonedParts, zonedToUtc, parseWhen, weekendDays } from '../src/time.js';
import { xLength, lintPost, graphemes } from '../src/lint.js';
import { littleText } from '../src/platforms/linkedin.js';
import { facets } from '../src/platforms/bluesky.js';
import { encrypt, decrypt, sign, unsign, hashPassword, verifyPassword } from '../src/crypto.js';
import { csvParse } from '../src/util.js';
import { scoreMetrics } from '../src/analytics.js';
import { priorScore } from '../src/platforms/specs.js';

test('time zone round trip, including DST', () => {
  const d = zonedToUtc(2026, 12, 24, 19, 30, 'Asia/Dubai');
  assert.equal(d.toISOString(), '2026-12-24T15:30:00.000Z');
  const p = zonedParts(d, 'Asia/Dubai');
  assert.deepEqual([p.hour, p.minute, p.dow], [19, 30, 4]);
  // London summer time
  assert.equal(zonedToUtc(2026, 7, 1, 9, 0, 'Europe/London').toISOString(), '2026-07-01T08:00:00.000Z');
  assert.equal(zonedToUtc(2026, 1, 1, 9, 0, 'Europe/London').toISOString(), '2026-01-01T09:00:00.000Z');
});

test('parseWhen understands the formats Claude and people use', () => {
  const now = new Date('2026-12-20T10:00:00Z');
  assert.equal(parseWhen('2026-12-24 19:30', 'Asia/Dubai').toISOString(), '2026-12-24T15:30:00.000Z');
  assert.equal(parseWhen('2026-12-24T19:30:00+04:00', 'UTC').toISOString(), '2026-12-24T15:30:00.000Z');
  assert.equal(parseWhen('tomorrow 9pm', 'Asia/Dubai', now).toISOString(), '2026-12-21T17:00:00.000Z');
  assert.equal(parseWhen('+2h', 'UTC', now).toISOString(), '2026-12-20T12:00:00.000Z');
  assert.equal(parseWhen('nonsense', 'UTC'), null);
});

test('Gulf weekends', () => {
  assert.deepEqual(weekendDays('Asia/Dubai'), [6, 0]);
  assert.deepEqual(weekendDays('Asia/Riyadh'), [5, 6]);
});

test('X weighted length counts URLs as 23 and CJK/emoji as 2', () => {
  assert.equal(xLength('hello https://example.com/a/very/long/path/that/goes/on'), 6 + 23);
  assert.equal(xLength('日本'), 4);
  assert.equal(xLength('ok 👍'), 3 + 2);
  assert.equal(graphemes('👨‍👩‍👧 hi'), 4);
});

test('lint catches hard limits and gives reach advice', () => {
  const img = { kind: 'image', mime: 'image/png', bytes: 1000, filename: 'a.png' };
  let r = lintPost({ platform: 'instagram', body: 'hi' });
  assert.ok(r.errors.some((e) => /needs/.test(e)));
  r = lintPost({ platform: 'instagram', body: 'hi https://x.com ' + Array.from({ length: 12 }, (_, i) => `#t${i}`).join(' '), media: [img] });
  assert.equal(r.errors.length, 0);
  assert.ok(r.warnings.some((w) => /not clickable/.test(w)));
  assert.ok(r.warnings.some((w) => /hashtags/.test(w)));
  r = lintPost({ platform: 'x', body: 'a'.repeat(281) });
  assert.ok(r.errors[0].includes('281'));
  r = lintPost({ platform: 'x', body: 'a'.repeat(200) + '\n---\n' + 'b'.repeat(200) });
  assert.equal(r.errors.length, 0, 'thread parts are checked separately');
  r = lintPost({ platform: 'reddit', body: 'text' });
  assert.equal(r.errors.length, 2);
  r = lintPost({ platform: 'bluesky', body: 'x'.repeat(301) });
  assert.equal(r.errors.length, 1);
});

test('LinkedIn little-text escaping keeps hashtags as hashtags', () => {
  assert.equal(littleText('Hi (team) #Brand_2027 & *bold*'), 'Hi \\(team\\) {hashtag|\\#|Brand_2027} & \\*bold\\*');
  assert.equal(littleText('price#1 stays'), 'price\\#1 stays');
});

test('Bluesky facets use UTF-8 byte offsets', () => {
  const t = 'café #brand https://oldport.ae';
  const f = facets(t);
  const tag = f.find((x) => x.features[0].tag === 'brand');
  assert.deepEqual(tag.index, { byteStart: 6, byteEnd: 12 });
  const link = f.find((x) => x.features[0].uri);
  assert.equal(link.features[0].uri, 'https://oldport.ae');
  assert.equal(link.index.byteEnd - link.index.byteStart, 'https://oldport.ae'.length);
});

test('secrets are encrypted and signatures verified', () => {
  const blob = encrypt({ access_token: 'secret-token' });
  assert.ok(!blob.includes('secret-token'));
  assert.deepEqual(decrypt(blob), { access_token: 'secret-token' });
  assert.equal(unsign(sign('123')), '123');
  assert.equal(unsign(sign('123').replace(/.$/, 'x')), null);
  const h = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', h));
  assert.ok(!verifyPassword('wrong', h));
});

test('CSV parser handles quotes, commas and newlines in fields', () => {
  const rows = csvParse('date,platforms,text\n2026-12-24,x|linkedin,"Hello, ""world""\nline two"\n,instagram,plain\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, 'Hello, "world"\nline two');
  assert.equal(rows[1].date, '');
});

test('score favours reach, then the platform signal', () => {
  const a = scoreMetrics('instagram', { views: 1000, likes: 10, saves: 0 });
  const b = scoreMetrics('instagram', { views: 1000, likes: 10, saves: 30 });
  const c = scoreMetrics('instagram', { views: 5000, likes: 10 });
  assert.ok(b > a && c > b);
  assert.equal(scoreMetrics('x', null), null);
});

test('LinkedIn priors prefer weekday mornings over weekend nights', () => {
  assert.ok(priorScore('linkedin', 2, 8, [6, 0]) > priorScore('linkedin', 6, 22, [6, 0]));
  assert.ok(priorScore('tiktok', 3, 20, [6, 0]) > priorScore('tiktok', 3, 4, [6, 0]));
});

test('client IP ignores forwarded headers unless a trusted proxy is configured', async () => {
  const { clientIp } = await import('../src/auth.js');
  const req = (h) => ({ headers: h, socket: { remoteAddress: '172.18.0.3' } });
  const spoof = { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '5.6.7.8' };
  const before = process.env.PRIMETIME_TRUST_PROXY;
  try {
    delete process.env.PRIMETIME_TRUST_PROXY;
    assert.equal(clientIp(req(spoof)), '172.18.0.3');
    process.env.PRIMETIME_TRUST_PROXY = '1';
    assert.equal(clientIp(req({ 'x-forwarded-for': '9.9.9.9, 203.0.113.7', 'cf-connecting-ip': '5.6.7.8' })), '203.0.113.7');
    process.env.PRIMETIME_TRUST_PROXY = 'cloudflare';
    assert.equal(clientIp(req(spoof)), '5.6.7.8');
  } finally {
    if (before === undefined) delete process.env.PRIMETIME_TRUST_PROXY; else process.env.PRIMETIME_TRUST_PROXY = before;
  }
});

test('Windows background runner quotes paths and never times out', async () => {
  const { runnerScript, taskScript } = await import('../src/windows.js');
  const s = runnerScript({ node: 'C:\\Program Files\\nodejs\\node.exe', cli: 'C:\\primetime\\bin\\primetime.js', home: "C:\\Users\\O'Brien\\.primetime", port: 4100, keepAwake: true });
  assert.match(s, /\$ptHome = 'C:\\Users\\O''Brien\\\.primetime'/);
  assert.match(s, /SetThreadExecutionState\(\[uint32\]2147483649\)/);
  assert.match(s, /healthz/);
  assert.doesNotMatch(runnerScript({ cli: 'x', keepAwake: false }), /\$keepAwake = \$true/);
  const t = taskScript();
  assert.match(t, /-LogonType S4U/);
  assert.match(t, /ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
});
