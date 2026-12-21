// Feeds turn activity elsewhere into draft posts. Built in: GitHub releases (ship a release of one of
// your repos → launch posts land in the approval queue, written per platform if the Claude API key is set).
import { all, get, run, event } from './db.js';
import { id, nowIso, parseJson, log, http } from './util.js';
import { appCred } from './secrets.js';
import { createPost } from './service.js';
import { resolveAccounts } from './accounts.js';
import { adaptCopy, aiAvailable } from './ai.js';
import { SPECS } from './platforms/specs.js';

export function listFeeds() { return all('SELECT * FROM feeds ORDER BY created_at').map((f) => ({ ...f, config: parseJson(f.config, {}) })); }

export function addFeed({ project_id, kind = 'github_releases', config }) {
  if (kind !== 'github_releases') throw new Error('Only github_releases feeds exist for now.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(config?.repo || '')) throw new Error('config.repo looks like "owner/repo".');
  resolveAccounts(config.accounts || []);
  const fid = id('f_');
  run('INSERT INTO feeds(id, project_id, kind, config, created_at) VALUES(?,?,?,?,?)', fid, project_id, kind, JSON.stringify({ when: 'best', approval: 'required', ...config }), nowIso());
  return listFeeds().find((f) => f.id === fid);
}

export function removeFeed(fid) { run('DELETE FROM feeds WHERE id = ?', fid); }

function summarize(md = '') {
  const bullets = md.split('\n').map((l) => l.trim()).filter((l) => /^[-*] /.test(l)).map((l) => l.replace(/^[-*] /, '').replace(/\*\*/g, '')).slice(0, 3);
  if (bullets.length) return bullets.map((b) => `• ${b}`).join('\n');
  return md.replace(/[#*`>]/g, '').split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 220);
}

export async function pollFeeds() {
  for (const f of listFeeds()) {
    if (f.kind !== 'github_releases') continue;
    const headers = { accept: 'application/vnd.github+json' };
    if (appCred('GITHUB_TOKEN')) headers.authorization = `Bearer ${appCred('GITHUB_TOKEN')}`;
    let releases;
    try { releases = (await http(`https://api.github.com/repos/${f.config.repo}/releases`, { headers, query: { per_page: 5 } })).data; }
    catch (e) { log('warn', `feed ${f.config.repo}: ${e.message}`); continue; }
    const published = releases.filter((r) => !r.draft && (!r.prerelease || f.config.include_prereleases));
    if (!published.length) continue;
    if (!f.last_seen) { run('UPDATE feeds SET last_seen = ? WHERE id = ?', String(published[0].id), f.id); continue; }
    const fresh = [];
    for (const r of published) { if (String(r.id) === f.last_seen) break; fresh.push(r); }
    for (const r of fresh.reverse()) {
      // Release notes have no media, so skip media-only platforms (Instagram, TikTok, YouTube).
      const accounts = resolveAccounts(f.config.accounts || []).filter((a) => !SPECS[a.platform]?.requiresMedia && (a.platform !== 'reddit' || f.config.subreddit));
      if (!accounts.length) { run('UPDATE feeds SET last_seen = ? WHERE id = ?', String(r.id), f.id); continue; }
      const name = f.config.name || f.config.repo.split('/')[1];
      const base = `${name} ${r.tag_name} is out.\n\n${summarize(r.body)}\n\n${r.html_url}`;
      let overrides;
      if (aiAvailable()) {
        try {
          const platforms = [...new Set(accounts.map((a) => a.platform))];
          overrides = await adaptCopy({ brief: `Release ${r.tag_name} of ${name} (${f.config.repo}).\n\n${r.name || ''}\n${r.body || ''}`, platforms, link: r.html_url, voice: get('SELECT voice FROM projects WHERE id = ?', f.project_id)?.voice });
        } catch (e) { log('warn', `AI copy for ${f.config.repo}: ${e.message}`); }
      }
      try {
        const p = await createPost({ text: base, accounts: accounts.map((a) => a.id), overrides, when: f.config.when, approval: f.config.approval, project: f.project_id, campaign: `${name} ${r.tag_name}`, source: 'github', platform_options: { reddit: { title: `${name} ${r.tag_name}`, subreddit: f.config.subreddit } } });
        event('info', 'feed.release', `Drafted launch posts for ${f.config.repo} ${r.tag_name}`, { data: { post_id: p.id } });
      } catch (e) { log('warn', `feed post ${f.config.repo}: ${e.message}`); }
      run('UPDATE feeds SET last_seen = ? WHERE id = ?', String(r.id), f.id);
    }
  }
}
