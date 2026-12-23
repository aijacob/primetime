// Results for a period: the printable client report, the CSV export and the weekly digest.
import { all, getSetting } from './db.js';
import { getProject, listProjects } from './accounts.js';
import { growth } from './analytics.js';
import { runway } from './optimizer.js';
import { SPECS } from './platforms/specs.js';
import { htmlEscape as e } from './util.js';

const NUMS = ['views', 'likes', 'comments', 'shares', 'saves', 'clicks'];

function publishedRows(projectId, from, to) {
  return all(`SELECT t.id, t.account_id, t.published_at, t.external_url, a.platform, a.handle, COALESCE(t.body_override, p.body) body, p.campaign, p.pillar,
      COALESCE(m.views, m.reach) views, m.likes, m.comments, m.shares, m.saves, m.clicks
    FROM targets t JOIN posts p ON p.id = t.post_id JOIN accounts a ON a.id = t.account_id
    LEFT JOIN metrics m ON m.id = (SELECT MAX(id) FROM metrics WHERE target_id = t.id)
    WHERE t.status = 'published' AND a.project_id = ? AND t.published_at >= ? AND t.published_at < ? ORDER BY t.published_at`, projectId, from, to);
}
const total = (rows) => Object.fromEntries([['posts', rows.length], ...NUMS.map((k) => [k, rows.reduce((s, r) => s + (r[k] || 0), 0)])]);
const engagement = (t) => t.likes + t.comments + t.shares + t.saves;

export function buildReport({ project_id, days = 30 } = {}) {
  const project = getProject(project_id) || listProjects()[0];
  days = Math.min(400, Math.max(1, Math.round(Number(days)) || 30));
  const to = new Date(), from = new Date(to - days * 864e5), before = new Date(from - days * 864e5);
  const rows = publishedRows(project.id, from.toISOString(), to.toISOString());
  const fol = Object.fromEntries(growth({ project_id: project.id, days }).map((g) => [g.account_id, g]));
  const accounts = [...new Set([...rows.map((r) => r.account_id), ...Object.keys(fol)])].map((id) => {
    const mine = rows.filter((r) => r.account_id === id);
    return { account: fol[id]?.account || `${mine[0].platform}:${mine[0].handle}`, platform: fol[id]?.platform || mine[0].platform, handle: fol[id]?.handle || mine[0].handle, ...total(mine), followers: fol[id]?.followers ?? null, follower_change: fol[id]?.change ?? null };
  }).filter((a) => a.posts || a.followers != null).sort((a, b) => b.views - a.views);
  const pillars = [...new Set(rows.map((r) => r.pillar).filter(Boolean))].map((name) => ({ name, ...total(rows.filter((r) => r.pillar === name)) })).sort((a, b) => b.views - a.views);
  const top = [...rows].sort((a, b) => (b.views || 0) - (a.views || 0) || engagement(b) - engagement(a)).slice(0, 5)
    .map((r) => ({ account: `${r.platform}:${r.handle}`, platform: r.platform, handle: r.handle, published_at: r.published_at, url: r.external_url, views: r.views, engagement: engagement({ likes: r.likes || 0, comments: r.comments || 0, shares: r.shares || 0, saves: r.saves || 0 }), excerpt: r.body.slice(0, 180) }));
  return { brand: project.name, project_id: project.id, timezone: project.timezone, days, from: from.toISOString(), to: to.toISOString(), totals: total(rows), previous: total(publishedRows(project.id, before.toISOString(), from.toISOString())), accounts, pillars, top_posts: top };
}

const n = (v) => (v == null ? 'n/a' : Number(v).toLocaleString('en-US'));
const signed = (v) => (v == null ? '' : `${v >= 0 ? '+' : ''}${n(v)}`);
function versus(now, prev) {
  if (!prev) return 'no earlier period to compare';
  const p = Math.round((now / prev - 1) * 100);
  return p === 0 ? 'same as the period before' : `${Math.abs(p)}% ${p > 0 ? 'more' : 'less'} than the period before`;
}

export function reportHtml(r) {
  const day = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: r.timezone, day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso));
  const eng = engagement(r.totals), prevEng = engagement(r.previous);
  const name = (p) => SPECS[p]?.name || p;
  const max = Math.max(1, ...r.accounts.map((a) => a.views));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(r.brand)} social report</title><link rel="icon" href="/favicon.svg">
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>:root{color-scheme:light}body{font:15px/1.55 Archivo,system-ui,sans-serif;color:#1A1F2B;background:#fff;max-width:820px;margin:0 auto;padding:40px 24px}
h1{font-size:30px;line-height:1.15;margin:0;letter-spacing:-.02em}h2{font-size:18px;margin:36px 0 10px}p{margin:0}.muted{color:#5B6372}
.lead{font-size:19px;margin:22px 0 0;max-width:60ch}table{width:100%;border-collapse:collapse}th{text-align:left;font-weight:500;color:#5B6372;font-size:13px;border-bottom:1px solid #1A1F2B;padding:6px 10px 6px 0}
td{padding:9px 10px 9px 0;border-bottom:1px solid #D5D9E0;vertical-align:top}th.n,td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.bar{height:6px;background:#E3A21A;margin-top:5px;min-width:2px}.hint{background:#F7F8FA;padding:10px 14px;margin-bottom:28px;font-size:13px;color:#5B6372}a{color:inherit}
@media print{.hint{display:none}body{padding:0}tr{break-inside:avoid}}@media(max-width:600px){.wide{display:none}}</style></head><body>
<p class="hint">Print this page (Ctrl+P) to save it as a PDF. This box doesn't print. <a href="/#insights">Back to primetime</a></p>
<h1>${e(r.brand)} on social</h1><p class="muted">${day(r.from)} to ${day(r.to)}</p>
<p class="lead">${r.totals.posts ? `${n(r.totals.posts)} posts reached <b>${n(r.totals.views)} views</b>, ${versus(r.totals.views, r.previous.views)}. People liked, commented, shared or saved ${n(eng)} times, ${versus(eng, prevEng)}.` : 'Nothing was published in this period.'}</p>
${r.accounts.length ? `<h2>By account</h2><table><thead><tr><th>Account</th><th class="n">Posts</th><th class="n">Views</th><th class="n wide">Interactions</th><th class="n">Followers</th></tr></thead><tbody>${r.accounts.map((a) => `<tr><td><b>${e(a.handle)}</b> <span class="muted">${e(name(a.platform))}</span><div class="bar" style="width:${Math.round((a.views / max) * 100)}%"></div></td><td class="n">${n(a.posts)}</td><td class="n">${n(a.views)}</td><td class="n wide">${n(engagement(a))}</td><td class="n">${n(a.followers)}${a.follower_change != null ? `<div class="muted">${signed(a.follower_change)}</div>` : ''}</td></tr>`).join('')}</tbody></table>` : ''}
${r.top_posts.length ? `<h2>Posts that travelled furthest</h2><table><tbody>${r.top_posts.map((p) => `<tr><td>${e(p.excerpt)}<div class="muted">${e(name(p.platform))}, ${day(p.published_at)}${/^https?:/.test(p.url || '') ? `, <a href="${e(p.url)}">open</a>` : ''}</div></td><td class="n">${n(p.views)} views<div class="muted">${n(p.engagement)} interactions</div></td></tr>`).join('')}</tbody></table>` : ''}
${r.pillars.length ? `<h2>By topic</h2><table><thead><tr><th>Topic</th><th class="n">Posts</th><th class="n">Views</th><th class="n">Views per post</th></tr></thead><tbody>${r.pillars.map((p) => `<tr><td>${e(p.name)}</td><td class="n">${n(p.posts)}</td><td class="n">${n(p.views)}</td><td class="n">${n(Math.round(p.views / p.posts))}</td></tr>`).join('')}</tbody></table>` : ''}
</body></html>`;
}

// A cell starting with = + - @ would run as a formula in Excel; a leading apostrophe keeps it text.
const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function exportCsv({ project_id, days = 365 } = {}) {
  const project = getProject(project_id) || listProjects()[0];
  const rows = publishedRows(project.id, new Date(Date.now() - Math.min(3650, Number(days) || 365) * 864e5).toISOString(), new Date().toISOString());
  const head = ['published_at', 'platform', 'account', 'text', 'url', 'campaign', 'pillar', ...NUMS];
  return '\ufeff' + [head, ...rows.map((r) => [r.published_at, r.platform, r.handle, r.body, r.external_url, r.campaign, r.pillar, ...NUMS.map((k) => r[k])])].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function digest() {
  const low = getSetting('queue_low_days', 3);
  const lines = [];
  for (const p of listProjects()) {
    const r = buildReport({ project_id: p.id, days: 7 });
    if (!r.accounts.length) continue;
    const best = r.top_posts[0];
    const followers = r.accounts.reduce((s, a) => s + (a.follower_change || 0), 0);
    const short = runway().filter((x) => r.accounts.some((a) => a.account === `${x.platform}:${x.handle}`) && x.days_covered < low);
    lines.push([`${p.name}, last 7 days: ${n(r.totals.posts)} posts, ${n(r.totals.views)} views (${versus(r.totals.views, r.previous.views)}).`,
      best?.views ? `Best: "${best.excerpt.split('\n')[0].slice(0, 80)}" with ${n(best.views)} views on ${SPECS[best.platform]?.name || best.platform}.` : '',
      followers ? `Followers ${signed(followers)}.` : '', short.length ? `Running low: ${short.map((x) => `${x.platform}:${x.handle}`).join(', ')}.` : ''].filter(Boolean).join(' '));
  }
  const waiting = all("SELECT COUNT(*) n FROM targets WHERE status IN ('pending_approval','needs_attention','failed')")[0].n;
  if (lines.length && waiting) lines.push(`${waiting} post${waiting > 1 ? 's' : ''} waiting for you.`);
  return lines.join('\n');
}
