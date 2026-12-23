// Peak-hour optimizer.
// Each (weekday, hour) slot in the audience's time zone has a Bayesian estimate of "lift":
// how much better a post there does than this account's typical post (log scale).
// Prior = platform norms (worth ~2 posts of evidence). Evidence = your own published posts,
// smoothed across neighbouring hours/days. Scheduling uses Thompson sampling, so slots that
// *might* be great still get tried now and then instead of the schedule freezing on a guess.
import { all, get, run, tx } from './db.js';
import { priorScore } from './platforms/specs.js';
import { observations } from './analytics.js';
import { zonedParts, zonedToUtc, weekendDays, parseActiveHours, localDate, DAY_NAMES } from './time.js';
import { stdev, nowIso } from './util.js';
import { listAccounts, getAccount, getProject, quietOn } from './accounts.js';

const PRIOR_N = 2;
const PRIOR_SCALE = 0.8;
const HOUR_BW = 1.5;

function randn() {
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const cache = new Map();
export function invalidateModels() { cache.clear(); }

export function slotModel(account) {
  const key = account.id;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60e3) return hit.model;
  const weekend = weekendDays(account.tz);
  let obs = observations(account.id).map((o) => ({ ...o, w: 1 }));
  // Borrow a little strength from sibling accounts on the same platform (same project).
  for (const sib of listAccounts({ project_id: account.project_id, platform: account.platform })) {
    if (sib.id !== account.id) obs = obs.concat(observations(sib.id).map((o) => ({ ...o, w: 0.3 })));
  }
  let priorMean = 0;
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) priorMean += priorScore(account.platform, d, h, weekend);
  priorMean /= 168;
  const sigma = obs.length >= 5 ? Math.max(0.35, stdev(obs.map((o) => o.lift))) : 0.6;
  const isWe = (d) => weekend.includes(d);

  function estimate(dow, hour) {
    const mu0 = PRIOR_SCALE * (priorScore(account.platform, dow, hour, weekend) - priorMean);
    let S = 0, M = 0, n = 0;
    for (const o of obs) {
      let dh = Math.abs(o.hour - hour);
      dh = Math.min(dh, 24 - dh);
      const wh = Math.exp(-(dh * dh) / (2 * HOUR_BW * HOUR_BW));
      const wd = o.dow === dow ? 1 : isWe(o.dow) === isWe(dow) ? 0.5 : 0.15;
      const w = wh * wd * o.w;
      S += w; M += w * o.lift;
      if (w > 0.4) n += o.w;
    }
    const mean = (PRIOR_N * mu0 + M) / (PRIOR_N + S);
    return { mean, sd: sigma / Math.sqrt(PRIOR_N + S), n, prior: mu0 };
  }
  const model = { estimate, sample: (d, h) => { const e = estimate(d, h); return e.mean + e.sd * randn(); }, evidence: obs.filter((o) => o.w === 1).length };
  cache.set(key, { at: Date.now(), model });
  return model;
}

// Stable but not round minute offset per account/day, so posts don't all land on :00.
function minuteFor(accountId, y, m, d, h) {
  let x = 0;
  for (const c of `${accountId}${y}${m}${d}${h}`) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return [4, 9, 13, 17, 22, 26][x % 6];
}

function busyTimes(accountId, excludeTargetId, lookbackDays = 2) {
  return all(`SELECT scheduled_at, published_at FROM targets WHERE account_id = ? AND id IS NOT ? AND status IN ('scheduled','publishing','published')
    AND COALESCE(published_at, scheduled_at) > ?`, accountId, excludeTargetId || null, new Date(Date.now() - lookbackDays * 864e5).toISOString())
    .map((r) => new Date(r.published_at || r.scheduled_at).getTime());
}

/** Candidate slots on one local day for an account. */
function daySlots(account, dayOffset, fromMs) {
  const tz = account.tz;
  const [h0, h1] = parseActiveHours(account.active_hours);
  const base = zonedParts(new Date(fromMs + dayOffset * 864e5), tz);
  const out = [];
  const project = getProject(account.project_id);
  for (let i = h0; i < h1; i++) { // i runs past 24 when active hours cross midnight
    const h = i % 24;
    const min = minuteFor(account.id, base.year, base.month, base.day, h);
    const at = zonedToUtc(base.year, base.month, base.day, i, min, tz);
    const lp = zonedParts(at, tz);
    if (lp.hour !== h) continue; // DST gap
    if (project && quietOn(project.quiet_dates, localDate(at, project.timezone))) continue;
    out.push({ at, dow: lp.dow, hour: h, key: `${base.year}-${base.month}-${base.day}` });
  }
  return out;
}

const gapOk = (t, busy, gapMs) => busy.every((b) => Math.abs(b - t) >= gapMs);

/** Best concrete upcoming times by expected lift (for display, MCP and "best" scheduling). */
export function bestTimes(account, { count = 5, days = 7, from = new Date(), excludeTargetId, respectBusy = true } = {}) {
  const model = slotModel(account);
  const busy = respectBusy ? busyTimes(account.id, excludeTargetId) : [];
  const gap = (account.min_gap_minutes || 0) * 60e3;
  const fromMs = Math.max(from.getTime(), Date.now() + 10 * 60e3);
  const cands = [];
  for (let d = 0; d <= days; d++) for (const s of daySlots(account, d, fromMs)) {
    const t = s.at.getTime();
    if (t < fromMs || t > fromMs + days * 864e5) continue;
    if (!gapOk(t, busy, gap)) continue;
    const e = model.estimate(s.dow, s.hour);
    cands.push({ at: s.at.toISOString(), local: `${DAY_NAMES[s.dow]} ${String(s.hour).padStart(2, '0')}:${String(zonedParts(s.at, account.tz).minute).padStart(2, '0')}`, expected_lift_pct: Math.round((Math.exp(e.mean) - 1) * 100), confidence: +Math.min(1, e.n / 6).toFixed(2), score: e.mean - 0.015 * ((t - fromMs) / 864e5) });
  }
  const picked = [];
  for (const c of cands.sort((a, b) => b.score - a.score)) {
    if (picked.length >= count) break;
    if (picked.every((p) => Math.abs(new Date(p.at) - new Date(c.at)) >= Math.max(gap, 3 * 36e5))) picked.push(c);
  }
  return picked.map(({ score, ...r }) => r);
}

/** Single best slot within a window, honouring gaps and the daily cadence. */
export function pickBestSlot(account, { from = new Date(), withinHours = 72, excludeTargetId } = {}) {
  // Nothing free in the window (full days, quiet dates)? Look further out rather than ignoring the rules.
  for (const days of [Math.max(1, Math.ceil(withinHours / 24)), 14, 60, 400]) {
    const r = bestTimes(account, { count: 1, days, from, excludeTargetId });
    if (r[0]) return new Date(r[0].at);
  }
  throw new Error(`No open slot for ${account.platform}:${account.handle} in the next year. Check its active hours, gap and quiet days.`);
}

/**
 * Give every queued target of an account a time. Fills day by day: each day gets as many posts as the
 * cadence allows (fractional cadence = every other day etc.), placed at Thompson-sampled best hours.
 * Order is FIFO within priority, so a long queue keeps its sequence.
 */
export function assignQueued({ accountId, horizonDays = 400 } = {}) {
  const accounts = accountId ? [getAccount(accountId)] : listAccounts({ includePaused: false });
  let assigned = 0;
  for (const account of accounts.filter(Boolean)) {
    if (account.status !== 'active') continue;
    const queued = all(`SELECT t.id, t.not_before FROM targets t JOIN posts p ON p.id = t.post_id
      WHERE t.account_id = ? AND t.status = 'queued' ORDER BY p.priority DESC, t.created_at`, account.id);
    if (!queued.length) continue;
    const model = slotModel(account);
    const cadence = Math.max(0.03, account.cadence_per_day || 1);
    const busy = busyTimes(account.id, null, Math.max(2, 1 / cadence + 1));
    const gap = (account.min_gap_minutes || 0) * 60e3;
    // For less than one post a day, start from how long ago the last one went out.
    const past = busy.filter((b) => b <= Date.now());
    const sinceLast = past.length ? (Date.now() - Math.max(...past)) / 864e5 : Infinity;
    let credit = cadence >= 1 ? 0 : Math.min(1, sinceLast * cadence) - cadence;
    const fromMs = Date.now() + 10 * 60e3;
    const plan = [];
    for (let d = 0; d < horizonDays && plan.length < queued.length; d++) {
      const day = daySlots(account, d, fromMs);
      const slots = day.filter((s) => s.at.getTime() >= fromMs);
      if (!slots.length) continue; // day already over or quiet: no credit carried, so tomorrow doesn't double up
      credit = Math.min(credit + cadence, Math.max(1, cadence));
      // Count the whole day, including what already went out this morning.
      const dayStart = day[0].at.getTime() - 3600e3;
      const existing = busy.filter((b) => b >= dayStart && b < dayStart + 864e5).length;
      const room = Math.floor(credit + 1e-9) - existing;
      if (room <= 0) { credit = Math.max(0, credit - existing); continue; }
      const scored = slots.map((s) => ({ ...s, v: model.sample(s.dow, s.hour) })).sort((a, b) => b.v - a.v);
      const chosen = [];
      for (const s of scored) {
        if (chosen.length >= room || plan.length + chosen.length >= queued.length) break;
        const t = s.at.getTime();
        if (gapOk(t, busy, gap) && gapOk(t, chosen.map((c) => c.at.getTime()), gap)) chosen.push(s);
      }
      credit = Math.max(0, credit - existing - chosen.length);
      chosen.sort((a, b) => a.at - b.at);
      for (const c of chosen) { plan.push(c.at); busy.push(c.at.getTime()); }
    }
    plan.sort((a, b) => a - b);
    tx(() => {
      const pending = [...queued];
      for (const at of plan) {
        const i = pending.findIndex((q) => !q.not_before || new Date(q.not_before) <= at);
        if (i < 0) continue;
        const [q] = pending.splice(i, 1);
        run("UPDATE targets SET status = 'scheduled', scheduled_at = ?, slot_source = 'optimizer', updated_at = ? WHERE id = ? AND status = 'queued'", at.toISOString(), nowIso(), q.id);
        assigned++;
      }
    });
    resequence(account.id);
  }
  return assigned;
}

/**
 * Slots are filled one batch at a time, so a later post can land in an earlier hour on the same day.
 * Keep the queue's order: the set of future optimizer slots stays the same, but posts are re-dealt
 * into them by priority, then creation time. Slots in the next hour are left alone.
 */
function resequence(accountId) {
  const rows = all(`SELECT t.id, t.scheduled_at, t.not_before, p.priority, t.created_at FROM targets t JOIN posts p ON p.id = t.post_id
    WHERE t.account_id = ? AND t.status = 'scheduled' AND t.slot_source = 'optimizer' AND t.scheduled_at > ?`, accountId, new Date(Date.now() + 3600e3).toISOString());
  if (rows.length < 2) return;
  const slots = rows.map((r) => r.scheduled_at).sort();
  const order = [...rows].sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const next = new Map();
  for (const at of slots) {
    const i = order.findIndex((r) => !r.not_before || r.not_before <= at);
    if (i < 0) break;
    next.set(order.splice(i, 1)[0].id, at);
  }
  if (order.length) return; // a not_before constraint can't be satisfied by re-dealing; leave as is
  tx(() => { for (const r of rows) if (next.get(r.id) !== r.scheduled_at) run('UPDATE targets SET scheduled_at = ? WHERE id = ?', next.get(r.id), r.id); });
}

/** How many posts an account would need to be covered for the next `days` days, and how many it has. */
export function coverage(account, days = 7) {
  const until = new Date(Date.now() + days * 864e5).toISOString();
  const have = get("SELECT COUNT(*) n FROM targets WHERE account_id = ? AND status IN ('scheduled','queued','pending_approval','publishing') AND (scheduled_at IS NULL OR scheduled_at <= ?)", account.id, until).n;
  return { want: Math.max(1, Math.round((account.cadence_per_day || 1) * days)), have };
}

/** Queue runway per account: how many days of scheduled/queued content are left. */
export function runway() {
  return listAccounts({ includePaused: false }).map((a) => {
    const r = get("SELECT COUNT(*) n, MAX(scheduled_at) last FROM targets WHERE account_id = ? AND status IN ('scheduled','queued','pending_approval') AND (scheduled_at IS NULL OR scheduled_at > ?)", a.id, nowIso());
    const days = r.last ? Math.max(0, (new Date(r.last) - Date.now()) / 864e5) : 0;
    return { account_id: a.id, platform: a.platform, handle: a.handle, upcoming: r.n, days_covered: +days.toFixed(1), cadence_per_day: a.cadence_per_day };
  });
}
