// Autopilot keeps the queue full. You describe what the brand talks about (pillars, with the facts it may
// use); when an account has fewer posts lined up than its cadence needs, primetime drafts the missing ones
// in the brand voice, balanced across pillars, and holds them for approval.
import { all, run, event } from './db.js';
import { getProject, listProjects, listAccounts } from './accounts.js';
import { coverage } from './optimizer.js';
import { createPost } from './service.js';
import { aiAvailable, runSkill } from './ai.js';
import { SPECS } from './platforms/specs.js';
import { notify } from './notify.js';
import { nowIso, log, clamp } from './util.js';

const MAX_PER_RUN = 8;
const DEFAULTS = { enabled: false, days_ahead: 7, approval: true, language: '', accounts: [], pillars: [] };
export const autopilotOf = (project) => ({ ...DEFAULTS, ...(project?.autopilot || {}) });

// Platforms that work without an image or video. Reddit needs a human in the room.
const canWriteFor = (a) => a.status === 'active' && !SPECS[a.platform]?.requiresMedia && a.platform !== 'reddit';
const save = (pid, cfg) => run('UPDATE projects SET autopilot = ? WHERE id = ?', JSON.stringify(cfg), pid);

export function setAutopilot(pid, patch) {
  const project = getProject(pid);
  if (!project) throw new Error('Brand not found');
  const next = { ...autopilotOf(project) };
  if (patch.pillars !== undefined) {
    next.pillars = [].concat(patch.pillars || []).map((p) => ({ name: String(p.name || '').trim().slice(0, 60), notes: String(p.notes || '').trim().slice(0, 4000), share: clamp(Math.round(Number(p.share) || 1), 1, 10) })).filter((p) => p.name).slice(0, 12);
    if (new Set(next.pillars.map((p) => p.name.toLowerCase())).size < next.pillars.length) throw new Error('Two pillars have the same name.');
  }
  if (patch.accounts !== undefined) { const mine = new Set(listAccounts({ project_id: project.id }).map((a) => a.id)); next.accounts = [].concat(patch.accounts || []).filter((id) => mine.has(id)); }
  if (patch.days_ahead !== undefined) next.days_ahead = clamp(Math.round(Number(patch.days_ahead) || 7), 1, 30);
  if (patch.approval !== undefined) next.approval = !!patch.approval;
  if (patch.language !== undefined) next.language = String(patch.language || '').slice(0, 80);
  if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
  if (next.enabled && !next.pillars.length) throw new Error('Add at least one pillar before turning autopilot on.');
  if (next.enabled && !next.accounts.length) throw new Error('Pick at least one account for autopilot.');
  save(project.id, next);
  return next;
}

/** What each account still needs, and how the recent posts were spread over the pillars. */
export function autopilotStatus(pid) {
  const project = getProject(pid);
  const cfg = autopilotOf(project);
  const used = Object.fromEntries(all("SELECT pillar, COUNT(*) n FROM (SELECT p.pillar FROM posts p WHERE p.project_id = ? AND p.pillar IS NOT NULL AND EXISTS (SELECT 1 FROM targets t WHERE t.post_id = p.id AND t.status != 'cancelled') ORDER BY p.created_at DESC LIMIT 40) GROUP BY pillar", project.id).map((r) => [r.pillar, r.n]));
  return {
    ...cfg, available: aiAvailable(),
    pillars: cfg.pillars.map((p) => ({ ...p, recent: used[p.name] || 0 })),
    coverage: listAccounts({ project_id: project.id }).map((a) => ({ id: a.id, platform: a.platform, handle: a.handle, writable: canWriteFor(a), chosen: cfg.accounts.includes(a.id), ...coverage(a, cfg.days_ahead) })),
  };
}

/** Next n pillars, always the one furthest behind its share. */
export function spreadPillars(pillars, n) {
  const count = Object.fromEntries(pillars.map((p) => [p.name, p.recent || 0]));
  return Array.from({ length: n }, () => {
    const p = [...pillars].sort((a, b) => count[a.name] / a.share - count[b.name] / b.share)[0];
    count[p.name]++;
    return p;
  });
}

const busy = new Set();
export async function fillProject(pid) {
  const project = getProject(pid);
  if (!project) throw new Error('Brand not found');
  if (busy.has(project.id)) throw new Error('Autopilot is already writing for this brand.');
  const st = autopilotStatus(project.id);
  if (!st.available) throw new Error('Autopilot needs an AI key: Settings, AI writing.');
  if (!st.pillars.length) throw new Error('Add at least one pillar first.');
  const accounts = st.coverage.filter((a) => a.chosen && a.writable).map((a) => ({ ...a, need: Math.max(0, a.want - a.have) }));
  if (!accounts.length) throw new Error('Pick at least one account that can post text. Instagram, TikTok, YouTube and Pinterest need an image or video, so autopilot skips them.');
  const n = Math.min(MAX_PER_RUN, Math.max(...accounts.map((a) => a.need)));
  if (!n) return { created: 0, problems: [], message: `Every account is covered for the next ${st.days_ahead} days.` };
  busy.add(project.id);
  try {
    const recent = all('SELECT body FROM posts WHERE project_id = ? ORDER BY created_at DESC LIMIT 40', project.id).map((r) => r.body.split('\n')[0].slice(0, 110)).filter(Boolean);
    const { posts } = await runSkill('plan', {
      project: project.id, accounts: accounts.map((a) => a.id), platforms: [...new Set(accounts.filter((a) => a.need).map((a) => a.platform))],
      pillars: spreadPillars(st.pillars, n).map(({ name, notes }) => ({ name, notes })), avoid: recent, language: st.language,
    });
    let created = 0; const problems = [];
    for (const [i, post] of posts.slice(0, n).entries()) {
      const to = accounts.filter((a) => a.need > i && post.variants[a.platform]);
      if (!to.length) continue;
      try {
        await createPost({ project: project.id, text: post.variants[to[0].platform], overrides: post.variants, accounts: to.map((a) => a.id), approval: st.approval ? 'required' : 'auto', pillar: post.pillar, campaign: post.pillar, source: 'autopilot' });
        created++;
      } catch (e) { problems.push(e.message.split('\n').pop()); }
    }
    save(project.id, { ...autopilotOf(getProject(project.id)), last_run: nowIso(), last_created: created });
    const message = `${created} post${created === 1 ? '' : 's'} drafted for ${project.name}${st.approval ? ', waiting for your approval' : ' and scheduled'}.`;
    event('info', 'autopilot', message);
    return { created, problems, message };
  } finally { busy.delete(project.id); }
}

export async function runAutopilot() {
  for (const p of listProjects()) {
    if (!autopilotOf(p).enabled || !aiAvailable()) continue;
    try { const r = await fillProject(p.id); if (r.created) await notify('autopilot', r.message); }
    catch (e) { log('warn', `autopilot ${p.name}: ${e.message}`); event('warn', 'autopilot', `${p.name}: ${e.message}`); }
  }
}
