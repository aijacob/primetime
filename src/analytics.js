import { all, get, run } from './db.js';
import { SPECS } from './platforms/specs.js';
import { zonedParts, localDate, DAY_NAMES } from './time.js';
import { median, nowIso, parseJson, splitThread } from './util.js';
import { getAccount, listAccounts } from './accounts.js';

/**
 * One number per post, on a log scale so a 2x better post is +0.69 regardless of account size.
 * Views/reach lead (you want reach); the platform's favourite signals (saves on IG, shares on
 * TikTok, replies on X…) add on top because they predict how far a post travels next.
 */
export function scoreMetrics(platform, m) {
  if (!m) return null;
  const w = SPECS[platform]?.weights || { likes: 1, comments: 2, shares: 3, saves: 2, clicks: 1 };
  const e = (m.likes || 0) * w.likes + (m.comments || 0) * w.comments + (m.shares || 0) * w.shares + (m.saves || 0) * w.saves + (m.clicks || 0) * w.clicks;
  const reach = m.views ?? m.reach;
  if (reach == null && !e) return m.likes === 0 ? 0 : null;
  if (reach != null) return Math.log1p(reach) + 0.5 * Math.log1p(e);
  return 1.3 * Math.log1p(e);
}

export function recordMetrics(target_id, m, source = 'api') {
  const t = get('SELECT published_at FROM targets WHERE id = ?', target_id);
  if (!t) throw new Error('Unknown target');
  const age = t.published_at ? (Date.now() - new Date(t.published_at).getTime()) / 36e5 : null;
  const n = (v) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? null : Math.round(Number(v)));
  run(`INSERT INTO metrics(target_id, collected_at, age_hours, views, reach, likes, comments, shares, saves, clicks, watch_time, raw, source)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, target_id, nowIso(), age, n(m.views), n(m.reach), n(m.likes), n(m.comments), n(m.shares), n(m.saves), n(m.clicks),
  m.watch_time ?? null, m.raw ? JSON.stringify(m.raw) : null, source);
}

/**
 * Per target: `latest` for showing totals, and `fair` for comparing posts. `fair` is the first reading
 * at least 20 hours in, so a week-old post isn't "better" than yesterday's just for being older, and a
 * post from an hour ago doesn't count as a flop. Numbers typed in by hand stand in when there is no reading.
 */
function metricsFor(accountId, since) {
  const out = new Map();
  for (const r of all('SELECT m.* FROM metrics m JOIN targets t ON t.id = m.target_id WHERE t.account_id = ? AND t.published_at > ? ORDER BY m.id', accountId, since)) {
    const cur = out.get(r.target_id) || {};
    if (r.source === 'api') { if (!cur.api && (r.age_hours ?? 0) >= 20) cur.api = r; } else cur.manual = r;
    cur.latest = r;
    out.set(r.target_id, cur);
  }
  return out;
}

/** Published posts of an account with their score and lift vs. the account's own median. */
export function observations(accountId, { days = 180 } = {}) {
  const acct = getAccount(accountId);
  if (!acct) return [];
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const rows = all(`SELECT t.id, t.published_at, t.external_url, t.options, t.body_override, p.body, p.format, p.media_ids, p.campaign
    FROM targets t JOIN posts p ON p.id = t.post_id
    WHERE t.account_id = ? AND t.status = 'published' AND t.published_at > ? ORDER BY t.published_at`, accountId, since);
  const mets = metricsFor(accountId, since);
  const obs = [];
  for (const r of rows) {
    const m = mets.get(r.id)?.latest;
    const value = scoreMetrics(acct.platform, mets.get(r.id)?.api || mets.get(r.id)?.manual);
    if (value == null) continue;
    const local = zonedParts(new Date(r.published_at), acct.tz);
    const body = r.body_override ?? r.body;
    obs.push({
      target_id: r.id, published_at: r.published_at, url: r.external_url, dow: local.dow, hour: local.hour, value, metrics: m,
      format: r.format === 'auto' ? inferFormat(parseJson(r.media_ids, []).length, body) : r.format,
      body, chars: [...body].length, hashtags: [...body.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((x) => x[1].toLowerCase()), campaign: r.campaign,
    });
  }
  const recent = obs.slice(-40).map((o) => o.value);
  const base = median(recent);
  for (const o of obs) o.lift = o.value - base;
  return obs;
}

function inferFormat(mediaCount, body) {
  if (!mediaCount) return splitThread(body).length > 1 ? 'thread' : 'text';
  return mediaCount > 1 ? 'carousel' : 'single media';
}

const pct = (lift) => Math.round((Math.exp(lift) - 1) * 100);

function groupLift(obs, keyFn, minN = 2) {
  const g = new Map();
  for (const o of obs) for (const k of [].concat(keyFn(o))) {
    if (k == null) continue;
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(o.lift);
  }
  return [...g.entries()].filter(([, v]) => v.length >= minN)
    .map(([k, v]) => ({ key: k, posts: v.length, lift_pct: pct(v.reduce((s, x) => s + x, 0) / v.length) }))
    .sort((a, b) => b.lift_pct - a.lift_pct);
}

const lenBucket = (n) => (n < 80 ? 'under 80 chars' : n < 200 ? '80–200 chars' : n < 600 ? '200–600 chars' : '600+ chars');

export async function accountInsights(accountId, { days = 90 } = {}) {
  const { slotModel, bestTimes } = await import('./optimizer.js');
  const acct = getAccount(accountId);
  const obs = observations(accountId, { days });
  const model = slotModel(acct);
  const heat = [];
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) {
    const e = model.estimate(d, h);
    heat.push({ dow: d, hour: h, lift_pct: pct(e.mean), confidence: Math.min(1, e.n / 6) });
  }
  const formats = groupLift(obs, (o) => o.format);
  const hashtags = groupLift(obs, (o) => o.hashtags).slice(0, 15);
  const lengths = groupLift(obs, (o) => lenBucket(o.chars));
  const sorted = [...obs].sort((a, b) => b.lift - a.lift);
  const top = sorted.slice(0, 5).map(brief);
  const bottom = sorted.slice(-3).reverse().map(brief);
  const upcoming = bestTimes(acct, { count: 6 });
  const recs = [];
  const evidence = obs.length;
  if (evidence < 8) recs.push(`Only ${evidence} measured posts so far. Times are still mostly based on platform norms; the model sharpens after ~15 posts spread across different hours.`);
  const topSlots = heat.filter((x) => x.confidence > 0.3).sort((a, b) => b.lift_pct - a.lift_pct).slice(0, 3);
  if (topSlots.length) recs.push(`Strongest windows so far: ${topSlots.map((s) => `${DAY_NAMES[s.dow]} ${String(s.hour).padStart(2, '0')}:00 (${s.lift_pct >= 0 ? '+' : ''}${s.lift_pct}%)`).join(', ')}.`);
  if (formats.length > 1) recs.push(`${formats[0].key} posts beat ${formats[formats.length - 1].key} posts by ${formats[0].lift_pct - formats[formats.length - 1].lift_pct} points. Shift the mix toward ${formats[0].key}.`);
  if (hashtags.length && hashtags[0].lift_pct > 15) recs.push(`#${hashtags[0].key} keeps showing up on your stronger posts (+${hashtags[0].lift_pct}%).`);
  if (lengths.length > 1) recs.push(`${lengths[0].key} captions do best here.`);
  const spec = SPECS[acct.platform];
  if (spec) recs.push(`${spec.name} rewards ${spec.signal}. Write for that action.`);
  const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);
  return {
    account: { id: acct.id, platform: acct.platform, handle: acct.handle, tz: acct.tz, cadence_per_day: acct.cadence_per_day },
    measured_posts: evidence, heatmap: heat, best_upcoming: upcoming, formats, hashtags, caption_length: lengths, top_posts: top, weakest_posts: bottom, recommendations: recs.map(cap),
  };
}

function brief(o) {
  return { target_id: o.target_id, published_at: o.published_at, url: o.url, lift_pct: pct(o.lift), views: o.metrics?.views ?? o.metrics?.reach ?? null, excerpt: o.body.slice(0, 120) };
}

export async function insights({ account_id, project_id, days = 90 } = {}) {
  const accts = account_id ? [getAccount(account_id)] : listAccounts({ project_id });
  const out = [];
  for (const a of accts.filter(Boolean)) out.push(await accountInsights(a.id, { days }));
  return out;
}

export function overviewStats() {
  const counts = Object.fromEntries(all('SELECT status, COUNT(*) n FROM targets GROUP BY status').map((r) => [r.status, r.n]));
  const by_project = {};
  for (const r of all('SELECT a.project_id pid, t.status, COUNT(*) n FROM targets t JOIN accounts a ON a.id = t.account_id GROUP BY a.project_id, t.status')) (by_project[r.pid] ??= {})[r.status] = r.n;
  const week = all(`SELECT a.platform, COUNT(*) n, SUM(COALESCE(m.views, m.reach, 0)) views FROM targets t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN (SELECT target_id, MAX(id) mid FROM metrics GROUP BY target_id) lm ON lm.target_id = t.id LEFT JOIN metrics m ON m.id = lm.mid
    WHERE t.status = 'published' AND t.published_at > ? GROUP BY a.platform`, new Date(Date.now() - 7 * 864e5).toISOString());
  return { counts, by_project, last7: week };
}

// ---------- followers ----------
export function recordFollowers(accountId, followers, tz = 'UTC') {
  if (!Number.isFinite(Number(followers))) return;
  run('INSERT INTO account_stats(account_id, day, followers) VALUES(?,?,?) ON CONFLICT(account_id, day) DO UPDATE SET followers = excluded.followers', accountId, localDate(new Date(), tz), Math.round(Number(followers)));
}
export function growth({ project_id, account_id, days = 90 } = {}) {
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  return listAccounts({ project_id }).filter((a) => !account_id || a.id === account_id).map((a) => {
    const series = all('SELECT day, followers FROM account_stats WHERE account_id = ? AND day >= ? ORDER BY day', a.id, since);
    const first = series[0], last = series.at(-1);
    return { account_id: a.id, account: `${a.platform}:${a.handle}`, platform: a.platform, handle: a.handle, followers: last?.followers ?? null, change: series.length > 1 ? last.followers - first.followers : null, since: first?.day || null, series };
  });
}

/** Hashtags you've used, with how posts carrying them did vs the account's typical post. */
export function hashtagStats({ account_ids = [], platform } = {}) {
  const accts = listAccounts().filter((a) => (!account_ids.length || account_ids.includes(a.id)) && (!platform || a.platform === platform));
  const agg = new Map();
  for (const a of accts) for (const o of observations(a.id)) for (const t of new Set(o.hashtags)) {
    const k = `${a.platform}|${t}`;
    if (!agg.has(k)) agg.set(k, { platform: a.platform, tag: '#' + t, posts: 0, lift: 0 });
    const x = agg.get(k); x.posts++; x.lift += o.lift;
  }
  return [...agg.values()].map((x) => ({ ...x, lift_pct: Math.round((Math.exp(x.lift / x.posts) - 1) * 100), lift: undefined }))
    .sort((a, b) => b.lift_pct * Math.min(1, b.posts / 3) - a.lift_pct * Math.min(1, a.posts / 3));
}

/** Results per campaign: reach, average lift, best post. */
export function campaignReport(campaign) {
  const rows = all(`SELECT t.id, t.account_id, t.published_at, t.external_url, a.platform, a.handle, COALESCE(t.body_override, p.body) body
    FROM targets t JOIN posts p ON p.id = t.post_id JOIN accounts a ON a.id = t.account_id WHERE p.campaign = ? AND t.status = 'published'`, campaign);
  const byAcct = new Map();
  for (const r of rows) { if (!byAcct.has(r.account_id)) byAcct.set(r.account_id, new Map(observations(r.account_id, { days: 400 }).map((o) => [o.target_id, o]))); }
  let views = 0, n = 0, liftSum = 0, best = null;
  for (const r of rows) {
    const o = byAcct.get(r.account_id).get(r.id);
    if (!o) continue;
    n++; liftSum += o.lift; views += o.metrics?.views ?? o.metrics?.reach ?? 0;
    if (!best || o.lift > best.lift) best = { ...o, platform: r.platform, handle: r.handle };
  }
  return {
    campaign, published: rows.length, measured: n, total_views: views,
    avg_lift_pct: n ? Math.round((Math.exp(liftSum / n) - 1) * 100) : null,
    best_post: best ? { account: `${best.platform}:${best.handle}`, url: best.url, lift_pct: Math.round((Math.exp(best.lift) - 1) * 100), excerpt: best.body.slice(0, 140) } : null,
  };
}
